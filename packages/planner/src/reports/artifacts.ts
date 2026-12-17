/**
 * Report Artifact Storage & Binding Verification (FLOW-01, F1 Grounding)
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  computeExternalReportAuthorityHash,
  isValidExternalReportAuthorityBinding,
  type ExternalReportAuthorityBinding,
  type ReportEvidence,
  type ReportKind,
} from '@wap/tool-schemas';

export interface ReportArtifact {
  id: string;
  kind: ReportKind;
  sourceTool: string;
  sourceLabel: string;
  actorUserId: string;
  workspaceId: string;
  items: unknown[];
  renderedText: string;
  contentHash: string;
  createdAt: string;
  externalAuthority?: ExternalReportAuthorityBinding;
  externalAuthorityHash?: string;
}

function hashesEqualConstantTime(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export class ReportArtifactStore {
  static readonly MAX_ARTIFACTS = 500;
  static readonly TTL_MS = 2 * 60 * 60 * 1000;

  private artifacts = new Map<string, ReportArtifact>();
  private timestamps = new Map<string, number>();
  private readonly maxArtifacts: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options?: { maxArtifacts?: number; ttlMs?: number; now?: () => number }) {
    this.maxArtifacts = options?.maxArtifacts ?? ReportArtifactStore.MAX_ARTIFACTS;
    this.ttlMs = options?.ttlMs ?? ReportArtifactStore.TTL_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  private pruneExpired(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, createdAtMs] of this.timestamps) {
      if (createdAtMs < cutoff) {
        this.timestamps.delete(id);
        this.artifacts.delete(id);
      } else {
        // Insertion order is monotonic under real clocks; still continue in case test clocks step non-monotonically.
      }
    }
  }

  createArtifact(params: {
    kind: ReportKind;
    sourceTool: string;
    sourceLabel: string;
    items: unknown[];
    renderedText: string;
    actor: { userId: string; workspaceId?: string | null };
    externalAuthority?: ExternalReportAuthorityBinding;
  }): ReportArtifact {
    this.pruneExpired();
    const nowMs = this.now();
    const id = `art_${nowMs}_${randomUUID().slice(0, 8)}`;
    const contentHash = createHash('sha256').update(params.renderedText).digest('hex');
    let externalAuthority: ExternalReportAuthorityBinding | undefined;
    let externalAuthorityHash: string | undefined;
    if (params.externalAuthority !== undefined) {
      if (!isValidExternalReportAuthorityBinding(params.externalAuthority)) {
        throw new Error('Invalid externalAuthority binding passed to ReportArtifactStore');
      }
      externalAuthority = structuredClone(params.externalAuthority);
      externalAuthorityHash = computeExternalReportAuthorityHash(externalAuthority);
    }
    const artifact: ReportArtifact = {
      id,
      kind: params.kind,
      sourceTool: params.sourceTool,
      sourceLabel: params.sourceLabel,
      actorUserId: params.actor.userId,
      workspaceId: params.actor.workspaceId ?? 'default',
      items: params.items,
      renderedText: params.renderedText,
      contentHash,
      createdAt: new Date(nowMs).toISOString(),
      ...(externalAuthority ? { externalAuthority, externalAuthorityHash } : {}),
    };
    while (this.artifacts.size >= this.maxArtifacts) {
      const oldestKey = this.artifacts.keys().next().value;
      if (oldestKey === undefined) break;
      this.artifacts.delete(oldestKey);
      this.timestamps.delete(oldestKey);
    }
    this.artifacts.set(id, artifact);
    this.timestamps.set(id, nowMs);
    return artifact;
  }

  getArtifact(id: string): ReportArtifact | undefined {
    this.pruneExpired();
    return this.artifacts.get(id);
  }

  verifyArtifact(
    evidence: ReportEvidence,
    actor: { userId: string; workspaceId?: string | null }
  ): { valid: boolean; error?: string } {
    this.pruneExpired();
    const artifact = this.artifacts.get(evidence.artifactId);
    if (!artifact) {
      return { valid: false, error: `Observation artifact '${evidence.artifactId}' not found` };
    }

    if (artifact.actorUserId !== actor.userId) {
      return { valid: false, error: `Actor mismatch: artifact belongs to '${artifact.actorUserId}', not '${actor.userId}'` };
    }

    const expectedWs = actor.workspaceId ?? 'default';
    if (artifact.workspaceId !== expectedWs) {
      return { valid: false, error: `Workspace mismatch: artifact belongs to '${artifact.workspaceId}', not '${expectedWs}'` };
    }

    if (artifact.contentHash !== evidence.contentHash) {
      return { valid: false, error: `Content hash mismatch for artifact '${evidence.artifactId}'` };
    }

    if (artifact.kind !== evidence.kind) {
      return { valid: false, error: `Kind mismatch: expected '${evidence.kind}', found '${artifact.kind}'` };
    }

    const requiresExternalAuthority =
      artifact.kind === 'external_report' ||
      evidence.kind === 'external_report' ||
      Boolean(artifact.externalAuthority) ||
      Boolean(artifact.externalAuthorityHash) ||
      Boolean(evidence.externalAuthority) ||
      Boolean(evidence.externalAuthorityHash);
    if (requiresExternalAuthority) {
      if (
        !artifact.externalAuthority ||
        !isValidExternalReportAuthorityBinding(artifact.externalAuthority) ||
        typeof artifact.externalAuthorityHash !== 'string'
      ) {
        return { valid: false, error: 'Missing server externalAuthority on observation artifact' };
      }
      if (
        !evidence.externalAuthority ||
        !isValidExternalReportAuthorityBinding(evidence.externalAuthority) ||
        typeof evidence.externalAuthorityHash !== 'string'
      ) {
        return { valid: false, error: 'Missing externalAuthority binding on reportEvidence' };
      }
      const artifactHash = computeExternalReportAuthorityHash(artifact.externalAuthority);
      const evidenceHash = computeExternalReportAuthorityHash(evidence.externalAuthority);
      if (
        !hashesEqualConstantTime(artifactHash, artifact.externalAuthorityHash) ||
        !hashesEqualConstantTime(evidenceHash, evidence.externalAuthorityHash) ||
        !hashesEqualConstantTime(evidence.externalAuthorityHash, artifact.externalAuthorityHash)
      ) {
        return { valid: false, error: 'External report authority hash mismatch' };
      }
    }

    return { valid: true };
  }
}
