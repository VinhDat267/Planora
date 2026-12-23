import { describe, expect, it } from 'vitest';
import {
  extractFilteredDispatchedTarget,
  runView,
  type RunRow,
} from '../../../src/services/schedules/run-state.js';

const NOW = new Date('2026-12-22T08:00:00.000Z');
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function makeDispatchedConfig(targetOverrides: Record<string, unknown> = {}) {
  return {
    version: 1 as const,
    workspaceMode: 'personal' as const,
    workspaceId: null,
    sources: [
      {
        pluginId: 'github',
        binding: {
          pluginId: 'github',
          bindingKey: 'native:github',
          credentialId: 'cred-gh-secret-id',
          identityVersion: 1,
          metadata: { apiToken: 'ghp_secretToken1234567890' },
        },
        params: { repos: ['acme/core'] },
      },
    ],
    destination: {
      pluginId: 'slack',
      binding: {
        pluginId: 'slack',
        bindingKey: 'native:slack',
        credentialId: 'cred-slack-secret-id',
        identityVersion: 1,
      },
      target: {
        channelId: 'C_ORIGINAL_1',
        channelName: 'kenh-goc',
        ...targetOverrides,
      },
    },
    includeAiSummary: false,
    configHash: HASH_A,
  };
}

function makeRunRow(overrides: Partial<RunRow> = {}): RunRow {
  return {
    id: 'run-1',
    schedule_id: 'sched-1',
    schedule_version: 1,
    trigger: 'scheduled',
    due_at: NOW,
    status: 'needs_attention',
    missed_count: 0,
    conv_id: 'conv-run-1',
    plan_id: null,
    error: 'DIGEST_DELIVERY_UNKNOWN: uncertain',
    delivery: null,
    dispatched_config: makeDispatchedConfig(),
    dispatched_config_hash: HASH_A,
    delivery_started_at: NOW,
    delivery_resolution: null,
    delivery_resolved_at: null,
    delivery_resolved_by: null,
    delivery_followup_run_id: null,
    created_at: NOW,
    ...overrides,
  };
}

describe('runView & extractFilteredDispatchedTarget', () => {
  it('exposes filtered dispatchedTarget during needs_attention (delivery: null) and strips secrets/bindings/config', () => {
    const row = makeRunRow({
      dispatched_config: makeDispatchedConfig({
        token: 'xoxb-secret-leak-12345',
        binding: { credentialId: 'cred-nested-secret' },
        displayName: 'Bearer super_secret_token_value',
        webhookUrl: 'https://hooks.slack.com/services/T00/B00/XXXX',
      }),
    });

    const view = runView(row, NOW, {
      kind: 'digest',
      version: 2,
      status: 'active',
      recurrence: { type: 'daily', time: '08:00' },
      digest_config: makeDispatchedConfig({ channelId: 'C_MUTATED_999', channelName: 'kenh-moi' }),
      digest_config_hash: HASH_B,
      digest_approved_at: NOW,
    });

    expect(view.state).toBe('needs_attention');
    expect(view.delivery).toBeNull();
    expect(view.dispatchedTarget).toEqual({
      destinationPluginId: 'slack',
      target: {
        channelName: 'kenh-goc',
        channelId: 'C_ORIGINAL_1',
      },
    });
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain('xoxb-secret-leak-12345');
    expect(serialized).not.toContain('cred-nested-secret');
    expect(serialized).not.toContain('super_secret_token_value');
    expect(serialized).not.toContain('hooks.slack.com');
    expect(serialized).not.toContain('cred-gh-secret-id');
    expect(serialized).not.toContain('C_MUTATED_999');
  });

  it('exposes filtered dispatchedTarget after retried_new_run (delivery: null)', () => {
    const row = makeRunRow({
      delivery_resolution: 'retried_new_run',
      delivery_resolved_at: NOW,
      delivery_resolved_by: 'user-1',
      delivery_followup_run_id: 'run-follow-1',
    });

    const view = runView(row, NOW);
    expect(view.delivery).toBeNull();
    expect(view.deliveryResolution).toBe('retried_new_run');
    expect(view.deliveryFollowupRunId).toBe('run-follow-1');
    expect(view.dispatchedTarget).toEqual({
      destinationPluginId: 'slack',
      target: {
        channelName: 'kenh-goc',
        channelId: 'C_ORIGINAL_1',
      },
    });
  });

  it('omits dispatchedTarget when dispatched_config is absent (never falls back to schedule.digest_config)', () => {
    const row = makeRunRow({ dispatched_config: null, dispatched_config_hash: null });
    const view = runView(row, NOW, {
      kind: 'digest',
      version: 1,
      status: 'active',
      recurrence: { type: 'daily', time: '08:00' },
      digest_config: makeDispatchedConfig({ channelId: 'C_MUTATED_999', channelName: 'kenh-moi' }),
      digest_config_hash: HASH_B,
      digest_approved_at: NOW,
    });
    expect(view.dispatchedTarget).toBeUndefined();
    expect(extractFilteredDispatchedTarget(null)).toBeNull();
  });
});
