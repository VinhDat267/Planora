/**
 * Report Evidence Binding & Dispatch Guard (FLOW-01, F1 Grounding)
 * Prevents execution of ungrounded or tampered report plans.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  ExternalReportAuthorityBinding,
  PlanResponse,
  ReportEvidence,
  ReportKind,
  ToolDefinition,
} from '@wap/tool-schemas';
import {
  computeExternalReportAuthorityHash,
  isValidExternalReportAuthorityBinding,
  requiresReportEvidence,
  reportOutputTargets,
} from '@wap/tool-schemas';
import { isExternalToolName } from '@wap/planner';
import type { MergedPluginRuntime } from './plugins/registry.js';

export interface ReportEvidenceValidationOptions {
  userId: string;
  workspaceId: string;
  expectedPlanHash?: string;
  planText?: string;
  observedArtifact?: {
    id: string;
    kind?: ReportKind;
    ownerUserId: string;
    workspaceId: string;
    contentHash: string;
    externalAuthority?: ExternalReportAuthorityBinding;
    externalAuthorityHash?: string;
  };
  toolCatalog?:
    | ReadonlyMap<string, Pick<ToolDefinition, 'sideEffect'>>
    | readonly Pick<ToolDefinition, 'name' | 'sideEffect'>[];
  readStepIds?: ReadonlySet<string>;
  liveExternalAuthority?: ExternalReportAuthorityBinding;
  requireLiveExternalAuthority?: boolean;
  enforceReportGrounding?: boolean;
  requestTexts?: string[];
}

function safeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function sameExternalAuthority(
  a: ExternalReportAuthorityBinding,
  b: ExternalReportAuthorityBinding,
): boolean {
  return (
    a.connectorId === b.connectorId &&
    a.approvedDefinitionHash === b.approvedDefinitionHash &&
    a.policyVersion === b.policyVersion &&
    a.scopeHash === b.scopeHash &&
    a.credentialId === b.credentialId &&
    a.identityVersion === b.identityVersion &&
    a.authConfigHash === b.authConfigHash &&
    a.authConfigVersion === b.authConfigVersion &&
    a.endpointOrigin === b.endpointOrigin
  );
}

/**
 * Extracts the credential-pinned external connector authority binding from a resolved
 * external runtime binding, failing closed if any required binding field is missing.
 */
export function extractLiveExternalReportAuthority(
  runtime:
    | {
        bindings?: MergedPluginRuntime['bindings'];
        toolBindings?: MergedPluginRuntime['toolBindings'];
        approvedDefinitionHashes?:
          | MergedPluginRuntime['approvedDefinitionHashes']
          | Readonly<Record<string, string>>;
      }
    | undefined,
  sourceTool: string,
  expectedConnectorId?: string,
): ExternalReportAuthorityBinding | undefined {
  if (!runtime || typeof sourceTool !== 'string' || !isExternalToolName(sourceTool)) {
    return undefined;
  }
  const bindingKey = runtime.toolBindings?.[sourceTool];
  const rawHashes = runtime.approvedDefinitionHashes;
  const approvedDefinitionHash =
    rawHashes instanceof Map
      ? rawHashes.get(sourceTool)
      : rawHashes && Object.hasOwn(rawHashes, sourceTool)
        ? (rawHashes as Readonly<Record<string, string>>)[sourceTool]
        : undefined;
  if (!bindingKey || typeof approvedDefinitionHash !== 'string' || approvedDefinitionHash.length === 0) {
    return undefined;
  }
  const binding = runtime.bindings?.[bindingKey];
  if (!binding || binding.pluginId !== 'external') {
    return undefined;
  }
  const cred = binding.credentialBinding;
  if (!cred) {
    return undefined;
  }
  if (expectedConnectorId && cred.connectorId !== expectedConnectorId) {
    return undefined;
  }
  const candidate: ExternalReportAuthorityBinding = {
    connectorId: cred.connectorId,
    approvedDefinitionHash,
    policyVersion: binding.policyVersion as number,
    scopeHash: binding.scopeHash as string,
    credentialId: cred.credentialId,
    identityVersion: cred.identityVersion,
    authConfigHash: cred.authConfigHash,
    authConfigVersion: cred.authConfigVersion,
    endpointOrigin: cred.endpointOrigin,
  };
  return isValidExternalReportAuthorityBinding(candidate) ? candidate : undefined;
}

/**
 * Checks whether a plan represents a factual report that requires ground truth verification.
 */
export function isReportPlan(plan: PlanResponse): boolean {
  if (plan.reportEvidence) return true;
  return requiresReportEvidence([plan.summary || '', plan.thinking || '']);
}

export async function validateReportEvidenceBinding(
  plan: PlanResponse,
  options: ReportEvidenceValidationOptions
): Promise<{ valid: boolean; error?: string }> {
  // 1. If plan claims to be or is detected as a report plan
  const targets = reportOutputTargets(plan.steps, {
    userTexts: options.requestTexts,
    workItemChoice: plan.reportEvidence?.workItemDisposition,
    readStepIds: options.readStepIds,
    toolCatalog: options.toolCatalog,
    stepPolicies: plan.connections?.stepPolicies,
  });
  const detectedAsReport = !!plan.reportEvidence || (options.requestTexts?.length
    ? requiresReportEvidence(options.requestTexts) : isReportPlan(plan));

  if (detectedAsReport && targets.length > 0 && !plan.reportEvidence) {
    if (options.enforceReportGrounding) {
      return {
        valid: false,
        error: 'Missing report evidence: unverified report plan cannot be approved or dispatched without server-signed grounding.',
      };
    }
  }

  // 2. If canonical plan hash was provided, verify plan content has not been tampered with
  if (options.expectedPlanHash) {
    const serialized = options.planText || JSON.stringify(plan);
    const currentHash = createHash('sha256').update(serialized).digest('hex');
    let structurallyEqual = true;
    if (options.planText) {
      try {
        structurallyEqual = isDeepStrictEqual(JSON.parse(options.planText), plan);
      } catch {
        structurallyEqual = false;
      }
    }
    if (currentHash !== options.expectedPlanHash || !structurallyEqual) {
      return {
        valid: false,
        error: `Plan hash mismatch: content altered or tampered. Expected ${options.expectedPlanHash}, calculated ${currentHash}`,
      };
    }
  }

  // 3. If reportEvidence is attached, verify its integrity and authority
  if (plan.reportEvidence) {
    const evidence: ReportEvidence = plan.reportEvidence;

    // Check step existence
    const targetStep = plan.steps.find((s) => s.id === evidence.stepId);
    if (!targetStep) {
      return {
        valid: false,
        error: `Invalid report evidence: target step '${evidence.stepId}' does not exist in plan`,
      };
    }

    // Check step argument existence
    const stepArgValue = targetStep.args?.[evidence.argument];
    if (typeof stepArgValue !== 'string') {
      return {
        valid: false,
        error: `Invalid report evidence: step argument '${evidence.argument}' is missing or not a string`,
      };
    }

    // Verify hash of step argument content against evidence contentHash
    const computedArgHash = createHash('sha256').update(stepArgValue).digest('hex');
    if (computedArgHash !== evidence.contentHash) {
      return {
        valid: false,
        error: `Content altered or tampered: step argument '${evidence.argument}' hash does not match reportEvidence contentHash`,
      };
    }
    for (const target of targets) {
      const value = plan.steps.find((step) => step.id === target.stepId)!.args[target.argument];
      if (typeof value !== 'string' || createHash('sha256').update(value).digest('hex') !== evidence.contentHash) {
        return { valid: false, error: `Unverified report content in step '${target.stepId}' argument '${target.argument}'` };
      }
    }

    // Verify against server-side observation artifact if provided
    if (!options.observedArtifact || options.observedArtifact.id !== evidence.artifactId) {
      return {
        valid: false,
        error: `Unverified observation artifact: observation not found on server for artifactId '${evidence.artifactId}'`,
      };
    }

    const artifact = options.observedArtifact;

    if (artifact.kind !== undefined && artifact.kind !== evidence.kind) {
      return {
        valid: false,
        error: `Observation artifact kind mismatch: expected '${evidence.kind}', found '${artifact.kind}'`,
      };
    }

    // Verify actor ownership
    if (artifact.ownerUserId !== options.userId) {
      return {
        valid: false,
        error: `Ownership mismatch: artifact '${artifact.id}' belongs to user '${artifact.ownerUserId}', unauthorized artifact for '${options.userId}'`,
      };
    }

    // Verify workspace ownership
    if (artifact.workspaceId !== options.workspaceId) {
      return {
        valid: false,
        error: `Workspace mismatch: artifact '${artifact.id}' belongs to workspace '${artifact.workspaceId}', not '${options.workspaceId}'`,
      };
    }

    // Verify content hash match with observation
    if (artifact.contentHash !== evidence.contentHash) {
      return {
        valid: false,
        error: `Content hash mismatch: server observation hash differs from plan reportEvidence`,
      };
    }

    const isExternalEvidence =
      evidence.kind === 'external_report' ||
      isExternalToolName(evidence.sourceTool) ||
      Boolean(evidence.externalAuthority) ||
      Boolean(evidence.externalAuthorityHash);

    if (isExternalEvidence) {
      if (evidence.kind !== 'external_report') {
        return {
          valid: false,
          error: `External source report must use kind 'external_report', found '${evidence.kind}'`,
        };
      }
      if (
        !evidence.externalAuthority ||
        !isValidExternalReportAuthorityBinding(evidence.externalAuthority) ||
        typeof evidence.externalAuthorityHash !== 'string' ||
        evidence.externalAuthorityHash.length === 0
      ) {
        return {
          valid: false,
          error: 'Missing or invalid credential-pinned externalAuthority metadata in external report evidence',
        };
      }
      const computedEvidenceAuthHash = computeExternalReportAuthorityHash(evidence.externalAuthority);
      if (!safeHexEqual(computedEvidenceAuthHash, evidence.externalAuthorityHash)) {
        return {
          valid: false,
          error: 'External report authority hash mismatch in plan reportEvidence',
        };
      }
      if (
        typeof artifact.externalAuthorityHash !== 'string' ||
        !safeHexEqual(artifact.externalAuthorityHash, evidence.externalAuthorityHash)
      ) {
        return {
          valid: false,
          error: 'External report authority hash mismatch against signed server observation artifact',
        };
      }
      if (artifact.externalAuthority) {
        if (
          !isValidExternalReportAuthorityBinding(artifact.externalAuthority) ||
          !sameExternalAuthority(artifact.externalAuthority, evidence.externalAuthority)
        ) {
          return {
            valid: false,
            error: 'External report authority binding differs from signed server observation artifact',
          };
        }
      }

      if (options.liveExternalAuthority !== undefined || options.requireLiveExternalAuthority) {
        const live = options.liveExternalAuthority;
        if (!live || !isValidExternalReportAuthorityBinding(live)) {
          return {
            valid: false,
            error: 'External connector runtime authority is unavailable or has been revoked',
          };
        }
        const liveAuthHash = computeExternalReportAuthorityHash(live);
        if (
          !sameExternalAuthority(live, evidence.externalAuthority) ||
          !safeHexEqual(liveAuthHash, evidence.externalAuthorityHash)
        ) {
          return {
            valid: false,
            error:
              'External connector credential, policy, schema definition, or endpoint authority changed after observation',
          };
        }
      }
    }
  }

  return { valid: true };
}
