import type { PlanStep } from '@wap/tool-schemas';
import {
  buildAcceptedAsyncError,
  isAcceptedAsync,
  isAcceptedAsyncEnvelope,
  isStopOnlyUnknownStep,
} from './accepted-async.js';
import type {
  ExecutionControllerOptions,
  ExecutionSummary,
  StepOutputs,
  StepState,
} from './types.js';

export class ExecutionController {
  private runner: ExecutionControllerOptions['runner'];
  private steps: PlanStep[];
  private onStepUpdate?: (stepId: string, state: StepState) => void | Promise<void>;
  private stepStates = new Map<string, StepState>();
  private stepOutputs: StepOutputs = new Map();
  private stopped = false;
  private readonly abortController = new AbortController();

  constructor(options: ExecutionControllerOptions) {
    this.runner = options.runner;
    this.steps = [...options.steps];
    this.onStepUpdate = options.onStepUpdate;

    for (const step of this.steps) {
      const saved = options.initialStates && Object.hasOwn(options.initialStates, step.id)
        ? options.initialStates[step.id] : undefined;
      if (saved?.status === 'running') throw new Error('Cannot restore running progress before reconciliation');
      this.stepStates.set(step.id, saved ? { ...saved, stepId: step.id } : {
        stepId: step.id,
        status: 'pending',
      });
      if (saved?.status === 'succeeded') this.stepOutputs.set(step.id, saved.output);
    }
  }

  private async updateStepState(stepId: string, partial: Partial<StepState>): Promise<StepState> {
    const existing = this.stepStates.get(stepId) || { stepId, status: 'pending' };
    const updated: StepState = { ...existing, ...partial };
    this.stepStates.set(stepId, updated);
    try {
      await this.onStepUpdate?.(stepId, updated);
    } catch (err) {
      this.stopped = true;
      this.stepStates.set(stepId, { stepId, status: 'unknown', error: err });
      throw err;
    }
    return updated;
  }

  getStepState(stepId: string): StepState | undefined {
    return this.stepStates.get(stepId);
  }

  getAllStepStates(): Record<string, StepState> {
    const result: Record<string, StepState> = {};
    for (const [id, state] of this.stepStates.entries()) {
      result[id] = state;
    }
    return result;
  }

  private isRunning: boolean = false;

  isExecuting(): boolean {
    return this.isRunning;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  getOutputs(): StepOutputs {
    return new Map(this.stepOutputs);
  }

  async stop(): Promise<ExecutionSummary> {
    this.stopped = true;
    this.abortController.abort();
    return { status: 'stopped' };
  }

  private findStopOnlyStep(): { step: PlanStep; state: StepState } | undefined {
    for (const candidateStep of this.steps) {
      const candidateState = this.stepStates.get(candidateStep.id);
      if (
        candidateState &&
        isStopOnlyUnknownStep({
          tool: candidateStep.tool,
          status: candidateState.status,
          error: candidateState.error,
        })
      ) {
        return { step: candidateStep, state: candidateState };
      }
    }
    return undefined;
  }

  async runUntilPause(): Promise<ExecutionSummary> {
    if (this.stopped) {
      return { status: 'stopped' };
    }
    if (this.isRunning) {
      return { status: 'partial' };
    }

    const existingStopOnly = this.findStopOnlyStep();
    if (existingStopOnly) {
      return {
        status: 'reconciliation_required',
        pausedAtStepId: existingStopOnly.step.id,
        error: existingStopOnly.state.error,
      };
    }

    this.isRunning = true;
    try {
      for (const step of this.steps) {
        if (this.stopped) {
          return { status: 'stopped' };
        }

        const currentState = this.stepStates.get(step.id);
        // Skip if already succeeded or skipped
        if (currentState?.status === 'succeeded' || currentState?.status === 'skipped') {
          continue;
        }
        // Restored failures require an explicit decision. Continuing past one
        // paused step must never replay another uncertain or failed operation.
        if (currentState?.status === 'failed' || currentState?.status === 'unknown') {
          return {
            status: currentState.status === 'unknown' ? 'reconciliation_required' : 'partial',
            pausedAtStepId: step.id,
            error: currentState.error,
          };
        }

        // Check dependsOn dependencies: must be either succeeded or skipped
        for (const depId of step.dependsOn || []) {
          const depState = this.stepStates.get(depId);
          if (!depState || (depState.status !== 'succeeded' && depState.status !== 'skipped')) {
            return {
              status: 'partial',
              pausedAtStepId: step.id,
              error: { message: `Waiting on dependency ${depId}` },
            };
          }
        }

        // Mark step running
        await this.updateStepState(step.id, { status: 'running' });

        // Execute step
        const result = await this.runner.executeStep(step, this.stepOutputs, { signal: this.abortController.signal });

        // Enforce HTTP 202 Accepted (accepted_async) stop BEFORE success branch so
        // stepOutputs is never recorded and downstream steps never run.
        if (isAcceptedAsyncEnvelope(result.output) || isAcceptedAsync(result.error)) {
          const acceptedError = isAcceptedAsync(result.error)
            ? result.error
            : buildAcceptedAsyncError(result.output);
          await this.updateStepState(step.id, {
            status: 'unknown',
            output: undefined,
            error: acceptedError,
          });
          return {
            status: 'reconciliation_required',
            pausedAtStepId: step.id,
            error: acceptedError,
          };
        }

        if (result.status === 'success' || result.status === 'succeeded') {
          this.stepOutputs.set(step.id, result.output);
          await this.updateStepState(step.id, {
            status: 'succeeded',
            output: result.output,
            error: undefined,
          });
        } else {
          // failed or unknown
          const failureStatus = result.status === 'unknown' ? 'unknown' : 'failed';
          await this.updateStepState(step.id, {
            status: failureStatus,
            error: result.error,
          });
          return {
            status: failureStatus === 'unknown' ? 'reconciliation_required' : this.stopped ? 'stopped' : 'partial',
            pausedAtStepId: step.id,
            error: result.error,
          };
        }
      }

      return { status: this.stopped ? 'stopped' : 'completed' };
    } finally {
      this.isRunning = false;
    }
  }

  private buildStopOnlyActionError(
    action: 'retry' | 'skip',
    requestedStepId: string,
    stopOnlyState: StepState,
  ): Error & { status: number; code: string } {
    const accepted202 = isAcceptedAsync(stopOnlyState.error);
    const code = accepted202 ? 'ACCEPTED_ASYNC' : 'EXTERNAL_UNKNOWN_STOP_ONLY';
    const targetKind = accepted202 ? 'an HTTP 202 Accepted step' : 'an external unknown step';
    const message =
      action === 'retry'
        ? `Cannot retry step '${requestedStepId}' unless its outcome is known; ${targetKind} can only be stopped`
        : `Cannot skip step '${requestedStepId}' because ${targetKind} can only be stopped`;
    return Object.assign(new Error(message), { status: 409, code });
  }

  async retryStep(stepId: string): Promise<ExecutionSummary> {
    if (this.stopped) throw new Error(`Cannot retry step '${stepId}' after execution was stopped`);
    const step = this.steps.find((s) => s.id === stepId);
    if (!step) {
      throw new Error(`Step '${stepId}' not found in plan`);
    }

    const current = this.stepStates.get(stepId);
    const stopOnly =
      (current && isStopOnlyUnknownStep({ tool: step.tool, status: current.status, error: current.error })
        ? { step, state: current }
        : undefined) ?? this.findStopOnlyStep();
    if (stopOnly) {
      throw this.buildStopOnlyActionError('retry', stepId, stopOnly.state);
    }
    if (current?.status !== 'failed') {
      throw new Error(`Cannot retry step '${stepId}' unless it failed and its outcome is known`);
    }

    await this.updateStepState(stepId, { status: 'pending', error: undefined });
    return this.runUntilPause();
  }

  async skipStepAndContinue(stepId: string): Promise<ExecutionSummary> {
    if (this.stopped) throw new Error(`Cannot skip step '${stepId}' after execution was stopped`);
    const step = this.steps.find((s) => s.id === stepId);
    if (!step) {
      throw new Error(`Step '${stepId}' not found in plan`);
    }

    const current = this.stepStates.get(stepId);
    const stopOnly =
      (current && isStopOnlyUnknownStep({ tool: step.tool, status: current.status, error: current.error })
        ? { step, state: current }
        : undefined) ?? this.findStopOnlyStep();
    if (stopOnly) {
      throw this.buildStopOnlyActionError('skip', stepId, stopOnly.state);
    }
    if (current?.status !== 'failed' && current?.status !== 'unknown') {
      throw new Error(`Cannot skip step '${stepId}' unless it failed or has an unknown outcome`);
    }

    await this.updateStepState(stepId, { status: 'skipped' });
    return this.runUntilPause();
  }
}
