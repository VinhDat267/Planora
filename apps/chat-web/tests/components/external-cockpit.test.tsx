/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { GenericConnectionBinding, PinnedStepPolicy } from '@wap/tool-schemas';
import { Cockpit, resourceDestination } from '../../src/components/Cockpit';
import { ExecutionMoment } from '../../src/pages/Cockpit/ExecutionMoment';
import { PlanMoment, sanitizePlanForTechPreview } from '../../src/pages/Cockpit/PlanMoment';
import { PreviewContents } from '../../src/pages/Cockpit/PreviewContents';
import { PreviewModal } from '../../src/pages/Cockpit/PreviewModal';
import { ReceiptMoment } from '../../src/pages/Cockpit/ReceiptMoment';
import { RecoveryMoment } from '../../src/pages/Cockpit/RecoveryMoment';
import {
  externalTargetSummary,
  extractAcceptedAsyncReceipt,
  isAcceptedAsyncStepError,
  isExternalTool,
  operation,
  sanitizeReceiptLocationUrl,
  serviceId,
  serviceName,
} from '../../src/pages/Cockpit/presentation';
import { handleSSEEvent, resetSSEState } from '../../src/hooks/use-sse';
import { apiClient } from '../../src/services/api-client';
import { useChatStore } from '../../src/store/chat-store';
import type { ActivePlan, ExecutionSnapshot, PlanStep } from '../../src/types';

vi.mock('../../src/services/api-client', () => ({
  apiClient: {
    getRuntime: vi.fn(async () => ({ runtimeMode: 'live' })),
    getConversations: vi.fn(async () => ({ conversations: [] })),
    getLatestExecutionSnapshot: vi.fn(async () => null),
  },
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useChatStore.getState().reset();
  resetSSEState();
});

const mcpBinding: GenericConnectionBinding = {
  pluginId: 'external',
  bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
  connectorId: '11111111-1111-4111-8111-111111111111',
  credentialId: 'cred-secret-uuid-1111',
  identityVersion: 1,
  endpointOrigin: 'https://mcp.northwind.example',
  authConfigHash: 'a'.repeat(64),
  scopeHash: 'b'.repeat(64),
  policyVersion: 3,
  definitionHashes: {
    'ext.crm.get_customer': 'c'.repeat(64),
  },
  credentialBinding: {
    connectorId: '11111111-1111-4111-8111-111111111111',
    credentialId: 'cred-secret-uuid-1111',
    identityVersion: 1,
    endpointOrigin: 'https://mcp.northwind.example',
    authConfigHash: 'a'.repeat(64),
    authConfigVersion: 1,
  },
  metadata: {
    slug: 'crm',
    displayName: 'Northwind CRM',
    driverType: 'mcp_http',
    endpointUrl: 'https://user:secret@mcp.northwind.example/stream?token=leaked',
    accessToken: 'raw-token-must-never-show',
  },
};

const restBinding: GenericConnectionBinding = {
  pluginId: 'external',
  bindingKey: 'ext:22222222-2222-4222-8222-222222222222',
  connectorId: '22222222-2222-4222-8222-222222222222',
  credentialId: 'cred-secret-uuid-2222',
  identityVersion: 1,
  endpointOrigin: 'https://api.billing.example',
  authConfigHash: 'd'.repeat(64),
  scopeHash: 'e'.repeat(64),
  policyVersion: 2,
  definitionHashes: {
    'ext.billing.create_invoice': 'f'.repeat(64),
  },
  metadata: {
    slug: 'billing',
    displayName: 'Billing REST',
    driverType: 'openapi_rest',
    baseUrl: 'https://api.billing.example/v1',
  },
};

const readPolicy: PinnedStepPolicy = {
  toolName: 'ext.crm.get_customer',
  sideEffect: 'read',
  requiresApproval: true,
  riskLevel: 'low',
  pluginId: 'external',
  bindingKey: mcpBinding.bindingKey,
  approvedDefinitionHash: 'c'.repeat(64),
};

const writePolicyWithGetVerb: PinnedStepPolicy = {
  toolName: 'ext.crm.get_customer',
  sideEffect: 'write',
  requiresApproval: true,
  riskLevel: 'high',
  pluginId: 'external',
  bindingKey: mcpBinding.bindingKey,
  approvedDefinitionHash: 'c'.repeat(64),
};

const billingWritePolicy: PinnedStepPolicy = {
  toolName: 'ext.billing.create_invoice',
  sideEffect: 'write',
  requiresApproval: true,
  riskLevel: 'medium',
  pluginId: 'external',
  bindingKey: restBinding.bindingKey,
  approvedDefinitionHash: 'f'.repeat(64),
};

describe('Subtask 3G-2: Cockpit external preview, HTTP 202 receipt, and stop-only recovery', () => {
  it('presentation helpers resolve ext.<slug> serviceId, policy-driven operation (no verb regex), target summary, and strict receipt URL sanitization', () => {
    expect(isExternalTool('ext.crm.get_customer')).toBe(true);
    expect(isExternalTool('github.get_issue')).toBe(false);

    expect(serviceId('ext.crm.get_customer')).toBe('ext.crm');
    expect(serviceId('ext.billing-api.create_invoice')).toBe('ext.billing-api');

    // Never guess 'read' from 'get_*' verb for ext.* tools!
    const writeOp = operation('ext.crm.get_customer', writePolicyWithGetVerb);
    expect(writeOp.sideEffect).toBe('write');
    expect(writeOp.action).not.toBe('Tra cứu dữ liệu');

    const failClosedOp = operation('ext.crm.get_customer');
    expect(failClosedOp.sideEffect).toBe('write');
    expect(failClosedOp.action).not.toBe('Tra cứu dữ liệu');

    const readOp = operation('ext.crm.get_customer', readPolicy);
    expect(readOp.sideEffect).toBe('read');
    expect(readOp.action).toBe('Tra cứu dữ liệu');

    expect(serviceName('ext.crm', [], { [mcpBinding.bindingKey]: mcpBinding })).toBe('Northwind CRM');
    expect(serviceName('ext.unknown', [])).toBe('ext.unknown');

    expect(sanitizeReceiptLocationUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeReceiptLocationUrl('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(sanitizeReceiptLocationUrl('https://api.billing.example/jobs/1\nX-Evil: 1')).toBeUndefined();
    expect(sanitizeReceiptLocationUrl('/relative/jobs/1')).toBeUndefined();
    expect(
      sanitizeReceiptLocationUrl('https://user:secret@api.billing.example/jobs/123?status=queued&token=bad#hash'),
    ).toBe('https://api.billing.example/jobs/123?status=queued');
    expect(sanitizeReceiptLocationUrl('http://127.0.0.1:4100/jobs/42')).toBe('http://127.0.0.1:4100/jobs/42');

    const mcpStep: PlanStep = {
      id: 'step_1',
      tool: 'ext.crm.get_customer',
      description: 'Lấy hồ sơ khách hàng',
      args: { customerEmail: 'vip@northwind.example' },
    };
    const restStep: PlanStep = {
      id: 'step_2',
      tool: 'ext.billing.create_invoice',
      description: 'Tạo hóa đơn',
      args: { amount: 250 },
    };
    const plan: ActivePlan = {
      id: 'plan-ext-1',
      summary: 'External plan',
      steps: [mcpStep, restStep],
      connections: {
        bindings: {
          [mcpBinding.bindingKey]: mcpBinding,
          [restBinding.bindingKey]: restBinding,
        },
        stepPolicies: {
          step_1: readPolicy,
          step_2: billingWritePolicy,
        },
      },
    };

    const mcpSummary = externalTargetSummary(mcpStep, plan);
    expect(mcpSummary).toBe('MCP https://mcp.northwind.example/stream · get_customer');
    expect(mcpSummary).not.toContain('secret');
    expect(mcpSummary).not.toContain('leaked');

    const restSummary = externalTargetSummary(restStep, plan);
    expect(restSummary).toBe('REST https://api.billing.example/v1 · create_invoice');

    expect(isAcceptedAsyncStepError({ code: 'ACCEPTED_ASYNC' })).toBe(true);
    expect(isAcceptedAsyncStepError({ details: { deliveryState: 'accepted_async' } })).toBe(true);
    expect(isAcceptedAsyncStepError(undefined, 'ACCEPTED_ASYNC')).toBe(true);
    expect(isAcceptedAsyncStepError(undefined, undefined, { deliveryState: 'accepted_async' })).toBe(true);
    expect(isAcceptedAsyncStepError({ message: 'Network timeout' })).toBe(false);
  });

  it('PlanMoment + PreviewContents + resourceDestination show "Chỉ đọc", cross-boundary approval warning, redacted target, and strip secrets from tech preview', () => {
    const step: PlanStep = {
      id: 'step_ext_read',
      tool: 'ext.crm.get_customer',
      description: 'Tra cứu thông tin khách hàng trên CRM ngoài',
      args: {
        customerEmail: 'ceo@acme.example',
        query: 'Hợp đồng Q4',
        apiKey: 'secret-inline-arg',
      },
    };
    const plan: ActivePlan = {
      id: 'plan-ext-read',
      summary: 'Tra cứu CRM ngoài',
      steps: [step],
      connections: {
        bindings: {
          [mcpBinding.bindingKey]: mcpBinding,
        },
        stepPolicies: {
          step_ext_read: readPolicy,
        },
      },
    };

    expect(resourceDestination(step, {}, plan)).toBe('MCP https://mcp.northwind.example/stream · get_customer');

    const { unmount } = render(
      <PlanMoment
        request="Kiểm tra khách hàng ceo@acme.example"
        runtimeMode="live"
        plan={plan}
        services={[]}
        destination={(s, labels) => resourceDestination(s, labels, plan)}
        onPreview={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        inlineComposer={null}
      />,
    );

    expect(document.querySelector('[data-gate-summary]')).toHaveTextContent('Chỉ đọc · 1 công cụ');
    expect(screen.getByTestId('external-read-approval-banner')).toHaveTextContent(
      /ngữ cảnh hội thoại|dữ liệu nội bộ/i,
    );
    expect(document.body).toHaveTextContent('Northwind CRM');
    expect(document.body).toHaveTextContent('https://mcp.northwind.example');
    expect(document.body).toHaveTextContent('MCP https://mcp.northwind.example/stream · get_customer');
    expect(document.body).not.toHaveTextContent('cred-secret-uuid-1111');
    expect(document.body).not.toHaveTextContent('raw-token-must-never-show');

    fireEvent.click(screen.getByRole('button', { name: /Chi tiết kỹ thuật/i }));
    const techPanel = document.getElementById('tech-details-panel')!;
    expect(techPanel).toBeInTheDocument();
    expect(techPanel).not.toHaveTextContent('cred-secret-uuid-1111');
    expect(techPanel).not.toHaveTextContent('credentialBinding');
    expect(techPanel).not.toHaveTextContent('raw-token-must-never-show');
    unmount();

    render(
      <PreviewContents
        step={step}
        destination={resourceDestination(step, {}, plan)}
        connections={plan.connections}
      />,
    );
    expect(screen.getByTestId('external-tool-preview')).toHaveTextContent(
      'MCP https://mcp.northwind.example/stream · get_customer',
    );
    expect(screen.getByTestId('external-read-approval-banner')).toBeInTheDocument();
    expect(screen.getByText('ceo@acme.example')).toBeInTheDocument();
    expect(screen.getByText('Hợp đồng Q4')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('secret-inline-arg');
  });

  it('preserves ACCEPTED_ASYNC errorCode & errorDetails across pure live SSE (without snapshot) -> RecoveryMoment -> ReceiptMoment (stopped)', async () => {
    const extWritePlan: ActivePlan = {
      id: 'plan-live-202',
      planHash: 'h'.repeat(64),
      summary: 'Tạo hóa đơn ngoài (SSE)',
      steps: [
        {
          id: 'step_1',
          tool: 'ext.billing.create_invoice',
          description: 'Gửi yêu cầu tạo hóa đơn',
          args: { amount: 500 },
        },
      ],
      connections: {
        bindings: { [restBinding.bindingKey]: restBinding },
        stepPolicies: { step_1: billingWritePolicy },
      },
    };

    useChatStore.getState().setConversationId('conv-live-202');
    useChatStore.getState().setActivePlan(extWritePlan);
    useChatStore.getState().setPlanStatus('preview');

    render(
      <Cockpit
        services={[]}
        servicesLoading={false}
        servicesError={null}
        onSendMessage={vi.fn()}
        onNewConversation={vi.fn()}
        onSelectConversation={vi.fn()}
        onSettings={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        recovery={{
          busy: false,
          error: null,
          onRetry: vi.fn(),
          onSkip: vi.fn(),
          onStop: vi.fn(),
          onContinue: vi.fn(),
          onEdit: vi.fn(),
        }}
      />,
    );
    await act(async () => {});

    act(() => {
      handleSSEEvent('exec_start', JSON.stringify({ planId: 'plan-live-202' }), undefined, 'conv-live-202');
      handleSSEEvent(
        'exec_step',
        JSON.stringify({
          planId: 'plan-live-202',
          stepId: 'step_1',
          status: 'unknown',
          error: {
            category: 'UNKNOWN',
            message: 'External request accepted asynchronously (HTTP 202 Accepted)',
            details: {
              code: 'ACCEPTED_ASYNC',
              deliveryState: 'accepted_async',
              statusCode: 202,
              location: 'http://127.0.0.1:4100/jobs/inv-live?token=secret',
              retryAfter: '15s',
            },
          },
        }),
        undefined,
        'conv-live-202',
      );
      handleSSEEvent(
        'exec_done',
        JSON.stringify({
          planId: 'plan-live-202',
          status: 'reconciliation_required',
          pausedAtStepId: 'step_1',
        }),
        undefined,
        'conv-live-202',
      );
    });

    expect(screen.getAllByText('Đã tiếp nhận, chờ đối chiếu').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('link', { name: 'http://127.0.0.1:4100/jobs/inv-live' })).toHaveAttribute(
      'href',
      'http://127.0.0.1:4100/jobs/inv-live',
    );
    expect(document.body).toHaveTextContent('15s');
    expect(screen.queryByRole('button', { name: /Thử lại|Sửa rồi|Bỏ qua|Làm tiếp/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dừng kế hoạch' })).toBeEnabled();

    act(() => {
      handleSSEEvent(
        'exec_done',
        JSON.stringify({ planId: 'plan-live-202', status: 'stopped' }),
        undefined,
        'conv-live-202',
      );
    });

    expect(screen.getByRole('heading', { level: 1, name: 'Kế hoạch đã dừng' })).toBeInTheDocument();
    expect(screen.getByText('Đã tiếp nhận, chờ đối chiếu')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'http://127.0.0.1:4100/jobs/inv-live' })).toBeInTheDocument();
    expect(document.body).toHaveTextContent('15s');
  });

  it('preserves ACCEPTED_ASYNC errorCode & errorDetails across live SSE -> RecoveryMoment (reconciliation_required) -> ReceiptMoment (stopped) and rejects unsafe location URLs', async () => {
    const extWritePlan: ActivePlan = {
      id: 'plan-202',
      planHash: 'h'.repeat(64),
      summary: 'Tạo hóa đơn ngoài',
      steps: [
        {
          id: 'step_1',
          tool: 'ext.billing.create_invoice',
          description: 'Gửi yêu cầu tạo hóa đơn',
          args: { amount: 500 },
        },
      ],
      connections: {
        bindings: { [restBinding.bindingKey]: restBinding },
        stepPolicies: { step_1: billingWritePolicy },
      },
    };

    useChatStore.getState().setConversationId('conv-202');
    useChatStore.getState().setActivePlan(extWritePlan);
    useChatStore.getState().setPlanStatus('preview');

    render(
      <Cockpit
        services={[]}
        servicesLoading={false}
        servicesError={null}
        onSendMessage={vi.fn()}
        onNewConversation={vi.fn()}
        onSelectConversation={vi.fn()}
        onSettings={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        recovery={{
          busy: false,
          error: null,
          onRetry: vi.fn(),
          onSkip: vi.fn(),
          onStop: vi.fn(),
          onContinue: vi.fn(),
          onEdit: vi.fn(),
        }}
      />,
    );
    await act(async () => {});

    act(() => {
      handleSSEEvent('exec_start', JSON.stringify({ planId: 'plan-202' }), undefined, 'conv-202');
      handleSSEEvent(
        'exec_step',
        JSON.stringify({
          planId: 'plan-202',
          stepId: 'step_1',
          status: 'unknown',
          error: {
            category: 'UNKNOWN',
            message: 'External request accepted asynchronously (HTTP 202 Accepted)',
            details: {
              code: 'ACCEPTED_ASYNC',
              deliveryState: 'accepted_async',
              statusCode: 202,
              location: 'https://user:secret@api.billing.example/jobs/inv-99?token=leak#frag',
              retryAfter: '30',
            },
          },
        }),
        undefined,
        'conv-202',
      );
      handleSSEEvent(
        'exec_done',
        JSON.stringify({
          planId: 'plan-202',
          status: 'reconciliation_required',
          pausedAtStepId: 'step_1',
        }),
        undefined,
        'conv-202',
      );
    });

    // Live SSE snapshot is not loaded yet; ensure RecoveryMoment still detects ACCEPTED_ASYNC via store
    expect(useChatStore.getState().stepErrorDetails.step_1).toMatchObject({
      code: 'ACCEPTED_ASYNC',
      details: expect.objectContaining({
        deliveryState: 'accepted_async',
        retryAfter: '30',
      }),
    });

    // Simulate snapshot arriving (and also test stop-only controls)
    act(() => {
      useChatStore.getState().setExecutionSnapshot({
        plan: { ...extWritePlan, id: 'plan-202', convId: 'conv-202', status: 'reconciliation_required' },
        execution: { status: 'reconciliation_required', pausedStepId: 'step_1' },
        steps: [
          {
            stepId: 'step_1',
            tool: 'ext.billing.create_invoice',
            status: 'unknown',
            error: {
              category: 'UNKNOWN',
              message: 'External request accepted asynchronously (HTTP 202 Accepted)',
              details: {
                code: 'ACCEPTED_ASYNC',
                deliveryState: 'accepted_async',
                statusCode: 202,
                location: 'https://user:secret@api.billing.example/jobs/inv-99?token=leak#frag',
                retryAfter: '30',
              },
            },
          },
        ],
        recoveryActions: ['stop'],
      });
    });

    expect(screen.getAllByText('Đã tiếp nhận, chờ đối chiếu').length).toBeGreaterThanOrEqual(1);
    const statusLink = screen.getByRole('link', { name: 'https://api.billing.example/jobs/inv-99' });
    expect(statusLink).toHaveAttribute('href', 'https://api.billing.example/jobs/inv-99');
    expect(statusLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(statusLink).toHaveAttribute('target', '_blank');
    expect(document.body).not.toHaveTextContent('user:secret');
    expect(document.body).toHaveTextContent('30');
    expect(screen.queryByRole('button', { name: /Thử lại|Sửa rồi|Bỏ qua|Làm tiếp/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dừng kế hoạch' })).toBeEnabled();
    expect(document.body).not.toHaveTextContent('bỏ qua bước này và làm tiếp');

    // User stops the plan -> transitions to ReceiptMoment ('stopped') and STILL shows ACCEPTED_ASYNC receipt!
    act(() => {
      handleSSEEvent(
        'exec_done',
        JSON.stringify({ planId: 'plan-202', status: 'stopped' }),
        undefined,
        'conv-202',
      );
    });

    expect(screen.getByRole('heading', { level: 1, name: 'Kế hoạch đã dừng' })).toBeInTheDocument();
    expect(screen.getByText('Đã tiếp nhận, chờ đối chiếu')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://api.billing.example/jobs/inv-99' })).toBeInTheDocument();
    expect(document.body).toHaveTextContent('30');
  });

  it('ReceiptMoment and RecoveryMoment never render javascript: or data: location URLs from ACCEPTED_ASYNC errorDetails', () => {
    const unsafeSnapshot: ExecutionSnapshot = {
      plan: {
        id: 'plan-unsafe-loc',
        convId: 'conv-1',
        status: 'reconciliation_required',
        summary: 'Unsafe URL check',
        steps: [
          {
            id: 's1',
            tool: 'ext.billing.create_invoice',
            description: 'Gửi hóa đơn',
            args: {},
          },
        ],
      },
      execution: { status: 'reconciliation_required', pausedStepId: 's1' },
      steps: [
        {
          stepId: 's1',
          tool: 'ext.billing.create_invoice',
          status: 'unknown',
          error: {
            code: 'ACCEPTED_ASYNC',
            message: 'Accepted',
            details: {
              code: 'ACCEPTED_ASYNC',
              deliveryState: 'accepted_async',
              location: 'javascript:alert(1)',
              retryAfter: '120',
            },
          },
        },
      ],
      recoveryActions: ['retry', 'skip', 'continue', 'stop'],
    };

    const { unmount } = render(
      <RecoveryMoment
        moment={8}
        snapshot={unsafeSnapshot}
        steps={[
          {
            id: 's1',
            tool: 'ext.billing.create_invoice',
            description: 'Gửi hóa đơn',
            status: 'unknown',
            error: 'Accepted',
            errorCode: 'ACCEPTED_ASYNC',
            errorDetails: unsafeSnapshot.steps[0].error && typeof unsafeSnapshot.steps[0].error === 'object'
              ? unsafeSnapshot.steps[0].error.details
              : undefined,
          },
        ]}
        services={[]}
        controls={{
          busy: false,
          error: null,
          onRetry: vi.fn(),
          onSkip: vi.fn(),
          onStop: vi.fn(),
          onContinue: vi.fn(),
          onEdit: vi.fn(),
        }}
      />,
    );

    expect(screen.getAllByText('Đã tiếp nhận, chờ đối chiếu').length).toBeGreaterThanOrEqual(1);
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(screen.queryByRole('link', { name: /javascript:/i })).toBeNull();
    // Even if server actions were permissive, ACCEPTED_ASYNC forces stop-only UI
    expect(screen.queryByRole('button', { name: /Thử lại|Sửa rồi|Bỏ qua|Làm tiếp/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dừng kế hoạch' })).toBeEnabled();
    unmount();

    render(
      <ReceiptMoment
        terminalStatus="stopped"
        steps={[
          {
            id: 's1',
            tool: 'ext.billing.create_invoice',
            description: 'Gửi hóa đơn',
            status: 'unknown',
            error: 'Accepted',
            errorCode: 'ACCEPTED_ASYNC',
            errorDetails: {
              code: 'ACCEPTED_ASYNC',
              deliveryState: 'accepted_async',
              location: 'data:text/html,<script>alert(1)</script>',
              retryAfter: '120',
            },
          },
        ]}
        planSteps={[{ id: 's1', tool: 'ext.billing.create_invoice', description: 'Gửi hóa đơn', args: {} }]}
        services={[]}
        destination={resourceDestination}
        onNewConversation={vi.fn()}
        onFollowup={vi.fn()}
      />,
    );
    expect(screen.getByText('Đã tiếp nhận, chờ đối chiếu')).toBeInTheDocument();
    expect(document.querySelector('a[href^="data:"]')).toBeNull();
  });

  it('P1-01 crash (unknown, recoveryActions: [stop], no ACCEPTED_ASYNC) hides retry/skip/continue, shows stop-only guidance, and keeps native skip working', () => {
    const p101Snapshot: ExecutionSnapshot = {
      plan: {
        id: 'plan-p101',
        convId: 'conv-p101',
        status: 'reconciliation_required',
        summary: 'External crash before receipt',
        steps: [
          {
            id: 's1',
            tool: 'ext.crm.create_contact',
            description: 'Tạo liên hệ CRM ngoài',
            args: {},
          },
        ],
      },
      execution: { status: 'reconciliation_required', pausedStepId: 's1' },
      steps: [
        {
          stepId: 's1',
          tool: 'ext.crm.create_contact',
          status: 'unknown',
          error: { code: 'EXTERNAL_UNKNOWN_STOP_ONLY', message: 'Interrupted before receipt' },
        },
      ],
      recoveryActions: ['stop'],
    };

    const { unmount } = render(
      <RecoveryMoment
        moment={9}
        snapshot={p101Snapshot}
        steps={[
          {
            id: 's1',
            tool: 'ext.crm.create_contact',
            description: 'Tạo liên hệ CRM ngoài',
            status: 'unknown',
            error: 'Interrupted before receipt',
            errorCode: 'EXTERNAL_UNKNOWN_STOP_ONLY',
          },
        ]}
        services={[]}
        controls={{
          busy: false,
          error: null,
          onRetry: vi.fn(),
          onSkip: vi.fn(),
          onStop: vi.fn(),
          onContinue: vi.fn(),
          onEdit: vi.fn(),
        }}
      />,
    );

    expect(screen.queryByRole('button', { name: /Thử lại|Sửa rồi|Bỏ qua|Làm tiếp/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dừng kế hoạch' })).toBeEnabled();
    expect(document.body).not.toHaveTextContent('bỏ qua bước này và làm tiếp');
    expect(document.body).toHaveTextContent(/không thể thử lại hoặc bỏ qua tự động/i);
    unmount();

    // Native unknown with skip allowed retains skip button & guidance
    const nativeUnknown: ExecutionSnapshot = {
      plan: {
        id: 'plan-native-unk',
        convId: 'conv-native-unk',
        status: 'partial',
        summary: 'Native unknown',
        steps: [
          {
            id: 's1',
            tool: 'trello.add_member',
            description: 'Gán thành viên Trello',
            args: {},
          },
        ],
      },
      execution: { status: 'partial', pausedStepId: 's1' },
      steps: [{ stepId: 's1', tool: 'trello.add_member', status: 'unknown' }],
      recoveryActions: ['skip', 'stop'],
    };

    render(
      <RecoveryMoment
        moment={8}
        snapshot={nativeUnknown}
        steps={[
          {
            id: 's1',
            tool: 'trello.add_member',
            description: 'Gán thành viên Trello',
            status: 'unknown',
          },
        ]}
        services={[]}
        controls={{
          busy: false,
          error: null,
          onRetry: vi.fn(),
          onSkip: vi.fn(),
          onStop: vi.fn(),
          onContinue: vi.fn(),
          onEdit: vi.fn(),
        }}
      />,
    );

    expect(
      screen.getByRole('button', { name: 'Đã thấy kết quả → Bỏ qua bước này và làm tiếp' }),
    ).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Dừng kế hoạch' })).toBeEnabled();
  });

  it('ReceiptMoment uses stepPolicies to render read output for ext.* reads and suppresses auto-read expansion for ext.* writes', () => {
    const readStepPlan: PlanStep = {
      id: 's_read',
      tool: 'ext.crm.get_customer',
      description: 'Đọc khách hàng CRM',
      args: { customerEmail: 'vip@northwind.example' },
    };
    const writeStepPlan: PlanStep = {
      id: 's_write',
      tool: 'ext.billing.create_invoice',
      description: 'Tạo hóa đơn ngoài',
      args: { amount: 100 },
    };

    render(
      <ReceiptMoment
        steps={[
          {
            id: 's_read',
            tool: 'ext.crm.get_customer',
            description: 'Đọc khách hàng CRM',
            status: 'succeeded',
            output: { id: 'cust-42', name: 'Northwind VIP' },
          },
          {
            id: 's_write',
            tool: 'ext.billing.create_invoice',
            description: 'Tạo hóa đơn ngoài',
            status: 'succeeded',
            output: { id: 'inv-88' },
          },
        ]}
        planSteps={[readStepPlan, writeStepPlan]}
        services={[]}
        bindings={{
          [mcpBinding.bindingKey]: mcpBinding,
          [restBinding.bindingKey]: restBinding,
        }}
        stepPolicies={{
          s_read: readPolicy,
          s_write: billingWritePolicy,
        }}
        destination={(s, labels) =>
          resourceDestination(s, labels, {
            connections: {
              bindings: {
                [mcpBinding.bindingKey]: mcpBinding,
                [restBinding.bindingKey]: restBinding,
              },
              stepPolicies: {
                s_read: readPolicy,
                s_write: billingWritePolicy,
              },
            },
          })
        }
        onNewConversation={vi.fn()}
        onFollowup={vi.fn()}
      />,
    );

    const cards = within(document.getElementById('receipt-chain')!).getAllByText(/Northwind CRM|Billing REST/);
    expect(cards.length).toBeGreaterThanOrEqual(2);
    // ResultFields rendered for s_read (displays friendlyFieldLabel/resultNames 'Tên' -> 'Northwind VIP' outside <details>)
    expect(screen.getByText('Northwind VIP')).toBeInTheDocument();
  });

  it('Fix Round 1 (#1): sanitizePlanForTechPreview redacts step args, snake_case secrets, and malformed URLs even when connections is absent', async () => {
    const stepWithSecrets: PlanStep = {
      id: 'step_sec_1',
      tool: 'ext.crm.get_customer',
      description: 'Tra cứu khách hàng',
      args: {
        customerEmail: 'ok@example.com',
        apiKey: 'secret-inline-arg',
        api_key: 'snake-api-key',
        credential_id: 'snake-cred-id',
        nested: {
          access_token: 'tok-snake',
          client_secret: 'sec-snake',
          bearerToken: 'bearer-tok',
          webhookSecret: 'wh-sec',
          credentialBinding: { id: 'bind-id' },
          endpointUrl: 'https://user:rawpass@bad url/with-secret',
          baseUrl: 'javascript:alert(1)',
          targetUrl: 'not-a-valid-url-secret',
          endpointOrigin: 'ftp://user:pass@evil.host',
        },
        url: 'https://user:secret@api.example/hook?token=leak&tab=overview#frag',
        badUrl: { url: 'ht tp://user:rawpass@malformed' },
      },
    };
    const planNoConn: ActivePlan = {
      id: 'plan-no-conn',
      summary: 'Kế hoạch không có connections',
      steps: [stepWithSecrets],
    };

    const sanitized = sanitizePlanForTechPreview(planNoConn);
    const json = JSON.stringify(sanitized);
    expect(json).not.toContain('secret-inline-arg');
    expect(json).not.toContain('api_key');
    expect(json).not.toContain('snake-api-key');
    expect(json).not.toContain('credential_id');
    expect(json).not.toContain('snake-cred-id');
    expect(json).not.toContain('access_token');
    expect(json).not.toContain('client_secret');
    expect(json).not.toContain('bearerToken');
    expect(json).not.toContain('webhookSecret');
    expect(json).not.toContain('credentialBinding');
    expect(json).not.toContain('rawpass');
    expect(json).not.toContain('javascript:alert(1)');
    expect(json).not.toContain('not-a-valid-url-secret');
    expect(json).not.toContain('token=leak');
    expect(json).toContain('ok@example.com');
    expect(json).toContain('https://api.example/hook?tab=overview');
    expect(json).toContain('[redacted]');

    const { unmount } = render(
      <PlanMoment
        runtimeMode="live"
        plan={planNoConn}
        services={[]}
        destination={(s, labels) => resourceDestination(s, labels, planNoConn)}
        onPreview={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        inlineComposer={null}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Chi tiết kỹ thuật/i }));
    const techPanel = document.getElementById('tech-details-panel')!;
    expect(techPanel).not.toHaveTextContent('secret-inline-arg');
    expect(techPanel).not.toHaveTextContent('api_key');
    expect(techPanel).not.toHaveTextContent('credential_id');
    expect(techPanel).not.toHaveTextContent('rawpass');
    unmount();

    // Cockpit.tsx fallback <details> branch (Cockpit.tsx:320) also uses sanitizePlanForTechPreview
    vi.spyOn(apiClient, 'getRuntime').mockResolvedValueOnce({ runtimeMode: 'live', schedulesEnabled: true });
    useChatStore.setState({
      conversationId: null,
      activePlan: planNoConn,
      planStatus: 'partial',
      messages: [
        {
          id: 'msg-sched-fallback',
          role: 'assistant',
          content: 'Schedule fallback',
          metadata: { type: 'schedule_proposal' },
        },
      ],
    });
    render(
      <Cockpit
        services={[]}
        servicesLoading={false}
        servicesError={null}
        onSendMessage={vi.fn()}
        onNewConversation={vi.fn()}
        onSelectConversation={vi.fn()}
        onSettings={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        recovery={null}
      />,
    );
    await act(async () => {});
    const fallbackPre = document.querySelector('#moment-schedule details pre');
    expect(fallbackPre).not.toBeNull();
    expect(fallbackPre!).not.toHaveTextContent('secret-inline-arg');
    expect(fallbackPre!).not.toHaveTextContent('api_key');
    expect(fallbackPre!).not.toHaveTextContent('credential_id');
    expect(fallbackPre!).not.toHaveTextContent('rawpass');
  });

  it('Fix Round 1 (#2): mixed myslack + ext.* write or approval-gated external read does not trigger slackRead safe tone and always sanitizes tech preview', () => {
    const mixedPlan: ActivePlan = {
      id: 'plan-mixed-slack-ext',
      summary: 'Đọc Slack rồi ghi hóa đơn ngoài',
      steps: [
        {
          id: 'step_slack',
          tool: 'myslack.conversations_history',
          description: 'Đọc kênh Slack',
          args: { channel: 'C123' },
        },
        {
          id: 'step_ext',
          tool: 'ext.billing.create_invoice',
          description: 'Tạo hóa đơn',
          args: { amount: 100, api_key: 'secret-inline-arg', credential_id: 'cred-mixed-1' },
        },
      ],
      connections: {
        myslack: {
          bindings: {
            c1: { atiUserId: 'ati-u1', connectionId: 'c1', workspaceId: 'T1', slackUserId: 'U1', identityVersion: 1 },
          },
          steps: {},
        },
        bindings: { [restBinding.bindingKey]: restBinding },
        stepPolicies: { step_ext: billingWritePolicy },
      },
    };

    const { unmount } = render(
      <PlanMoment
        runtimeMode="live"
        plan={mixedPlan}
        services={[]}
        destination={(s, labels) => resourceDestination(s, labels, mixedPlan)}
        onPreview={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        inlineComposer={null}
      />,
    );

    expect(document.body).not.toHaveTextContent('Chỉ đọc Slack sau khi duyệt');
    expect(document.querySelector('[data-approval-gate] .text-emerald-600')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Chi tiết kỹ thuật/i }));
    const techPanel = document.getElementById('tech-details-panel')!;
    expect(techPanel).not.toHaveTextContent('secret-inline-arg');
    expect(techPanel).not.toHaveTextContent('api_key');
    expect(techPanel).not.toHaveTextContent('credential_id');
    expect(techPanel).not.toHaveTextContent('cred-secret-uuid-2222');
    unmount();

    // Mixed myslack read + approval-gated ext.* read
    const mixedReadPlan: ActivePlan = {
      id: 'plan-mixed-slack-ext-read',
      summary: 'Đọc Slack rồi tra cứu CRM ngoài',
      steps: [
        {
          id: 'step_slack',
          tool: 'myslack.conversations_history',
          description: 'Đọc kênh Slack',
          args: { channel: 'C123' },
        },
        {
          id: 'step_ext_read',
          tool: 'ext.crm.get_customer',
          description: 'Tra cứu CRM ngoài',
          args: { customerEmail: 'vip@acme.example', api_key: 'secret-read-arg' },
        },
      ],
      connections: {
        myslack: {
          bindings: {
            c1: { atiUserId: 'ati-u1', connectionId: 'c1', workspaceId: 'T1', slackUserId: 'U1', identityVersion: 1 },
          },
          steps: {},
        },
        bindings: { [mcpBinding.bindingKey]: mcpBinding },
        stepPolicies: { step_ext_read: readPolicy },
      },
    };

    render(
      <PlanMoment
        runtimeMode="live"
        plan={mixedReadPlan}
        services={[]}
        destination={(s, labels) => resourceDestination(s, labels, mixedReadPlan)}
        onPreview={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        inlineComposer={null}
      />,
    );
    expect(document.body).not.toHaveTextContent('Chỉ đọc Slack sau khi duyệt');
    expect(document.querySelector('[data-approval-gate] .text-emerald-600')).toBeNull();
    expect(screen.getByTestId('external-read-approval-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Chi tiết kỹ thuật/i }));
    expect(document.getElementById('tech-details-panel')!).not.toHaveTextContent('secret-read-arg');
  });

  it('Fix Round 1 (#3 & #4): pure-SSE EXTERNAL_UNKNOWN_STOP_ONLY uses activePlan metadata and exposes only stop; moment 7 uses bindings and stepPolicy', async () => {
    const extUnknownPlan: ActivePlan = {
      id: 'plan-sse-p101',
      planHash: 'h'.repeat(64),
      summary: 'External SSE unknown stop-only',
      steps: [
        {
          id: 'step_1',
          tool: 'ext.crm.get_customer',
          description: 'Gửi dữ liệu sang CRM ngoài',
          args: {},
        },
      ],
      connections: {
        bindings: { [mcpBinding.bindingKey]: mcpBinding },
        stepPolicies: { step_1: writePolicyWithGetVerb },
      },
    };

    useChatStore.getState().setConversationId('conv-sse-p101');
    useChatStore.getState().setActivePlan(extUnknownPlan);
    useChatStore.getState().setPlanStatus('preview');

    const { unmount } = render(
      <Cockpit
        services={[]}
        servicesLoading={false}
        servicesError={null}
        onSendMessage={vi.fn()}
        onNewConversation={vi.fn()}
        onSelectConversation={vi.fn()}
        onSettings={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        recovery={{
          busy: false,
          error: null,
          onRetry: vi.fn(),
          onSkip: vi.fn(),
          onStop: vi.fn(),
          onContinue: vi.fn(),
          onEdit: vi.fn(),
        }}
      />,
    );
    await act(async () => {});

    // Right after exec_step(unknown) before exec_done(reconciliation_required), moment === 8 shows heading with Northwind CRM + target
    act(() => {
      handleSSEEvent('exec_start', JSON.stringify({ planId: 'plan-sse-p101' }), undefined, 'conv-sse-p101');
      handleSSEEvent(
        'exec_step',
        JSON.stringify({
          planId: 'plan-sse-p101',
          stepId: 'step_1',
          status: 'unknown',
          error: {
            code: 'EXTERNAL_UNKNOWN_STOP_ONLY',
            message: 'Crash before receipt',
          },
        }),
        undefined,
        'conv-sse-p101',
      );
    });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Northwind CRM');
    expect(document.body).toHaveTextContent('MCP https://mcp.northwind.example/stream · get_customer');

    // After exec_done(reconciliation_required), moment === 9 still retains Northwind CRM, target summary, and stop-only controls without snapshot
    act(() => {
      handleSSEEvent(
        'exec_done',
        JSON.stringify({
          planId: 'plan-sse-p101',
          status: 'reconciliation_required',
          pausedAtStepId: 'step_1',
        }),
        undefined,
        'conv-sse-p101',
      );
    });

    expect(document.body).toHaveTextContent('Northwind CRM');
    expect(document.body).toHaveTextContent('MCP https://mcp.northwind.example/stream · get_customer');
    expect(screen.queryByRole('button', { name: /Thử lại|Sửa rồi|Bỏ qua|Làm tiếp/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dừng kế hoạch' })).toBeEnabled();
    expect(document.body).not.toHaveTextContent('bỏ qua bước này và làm tiếp');
    unmount();

    // Minor #4: RecoveryMoment moment === 7 passes bindings to serviceName and stepPolicy to OutcomeLink
    const moment7Snapshot: ExecutionSnapshot = {
      plan: {
        id: 'plan-m7-ext',
        convId: 'conv-m7',
        status: 'failed',
        summary: 'Failed second step',
        steps: [
          { id: 's1', tool: 'ext.crm.get_customer', description: 'Đọc CRM', args: {} },
          { id: 's2', tool: 'ext.billing.create_invoice', description: 'Tạo hóa đơn', args: {} },
        ],
        connections: {
          bindings: {
            [mcpBinding.bindingKey]: mcpBinding,
            [restBinding.bindingKey]: restBinding,
          },
          stepPolicies: {
            s1: readPolicy,
            s2: billingWritePolicy,
          },
        },
      },
      execution: { status: 'failed', pausedStepId: 's2' },
      steps: [
        {
          stepId: 's1',
          tool: 'ext.crm.get_customer',
          status: 'succeeded',
          output: { url: 'https://crm.northwind.example/customers/1' },
        },
        { stepId: 's2', tool: 'ext.billing.create_invoice', status: 'failed', error: 'Bad request' },
      ],
      recoveryActions: ['retry', 'stop'],
    };

    render(
      <RecoveryMoment
        moment={7}
        snapshot={moment7Snapshot}
        steps={[
          {
            id: 's1',
            tool: 'ext.crm.get_customer',
            description: 'Đọc CRM',
            status: 'succeeded',
            output: { url: 'https://crm.northwind.example/customers/1' },
          },
          {
            id: 's2',
            tool: 'ext.billing.create_invoice',
            description: 'Tạo hóa đơn',
            status: 'failed',
            error: 'Bad request',
          },
        ]}
        services={[]}
        controls={{
          busy: false,
          error: null,
          onRetry: vi.fn(),
          onSkip: vi.fn(),
          onStop: vi.fn(),
          onContinue: vi.fn(),
          onEdit: vi.fn(),
        }}
      />,
    );

    expect(document.body).toHaveTextContent('Việc 1 (Northwind CRM)');
    const outcomeLink = screen.getByRole('link', { name: 'Mở kết quả' });
    expect(outcomeLink).toHaveAttribute('href', 'https://crm.northwind.example/customers/1');
  });

  it('Fix Round 1 (#5, #6, #7): empty endpointOrigin fallback in PlanMoment chips, store stale detail clearing, numeric retryAfter, ExecutionMoment amber badge, and PreviewModal external rendering', () => {
    // Minor #5: empty binding.endpointOrigin falls through cleanly to meta.baseUrl
    const emptyOriginBinding: GenericConnectionBinding = {
      ...restBinding,
      endpointOrigin: '',
      metadata: {
        ...restBinding.metadata,
        endpointOrigin: '',
        baseUrl: 'https://api.billing.example/v1',
      },
    };
    const planFallbackOrigin: ActivePlan = {
      id: 'plan-empty-origin',
      summary: 'Fallback origin chip',
      steps: [
        { id: 's1', tool: 'ext.billing.create_invoice', description: 'Tạo hóa đơn', args: { amount: 10 } },
      ],
      connections: {
        bindings: { [emptyOriginBinding.bindingKey]: emptyOriginBinding },
        stepPolicies: { s1: billingWritePolicy },
      },
    };
    const { unmount } = render(
      <PlanMoment
        runtimeMode="live"
        plan={planFallbackOrigin}
        services={[]}
        destination={(s, labels) => resourceDestination(s, labels, planFallbackOrigin)}
        onPreview={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        inlineComposer={null}
      />,
    );
    expect(document.body).toHaveTextContent('Billing REST · https://api.billing.example/v1');
    unmount();

    // Minor #6: chat-store clears stale stepErrorDetails on failed/unknown plain error
    useChatStore.getState().updateStepStatus('s1', 'unknown', {
      code: 'ACCEPTED_ASYNC',
      message: 'Accepted',
      details: { code: 'ACCEPTED_ASYNC', deliveryState: 'accepted_async', retryAfter: 45 },
    });
    expect(useChatStore.getState().stepErrorDetails.s1).toBeDefined();
    useChatStore.getState().updateStepStatus('s1', 'failed', 'Connection refused');
    expect(useChatStore.getState().stepErrorDetails.s1).toBeUndefined();

    useChatStore.getState().updateStepStatus('s2', 'unknown', {
      code: 'ACCEPTED_ASYNC',
      message: 'Accepted',
      details: { code: 'ACCEPTED_ASYNC', deliveryState: 'accepted_async' },
    });
    expect(useChatStore.getState().stepErrorDetails.s2).toBeDefined();
    useChatStore.getState().updateStepStatus('s2', 'unknown', { message: 'Plain timeout without code' });
    expect(useChatStore.getState().stepErrorDetails.s2).toBeUndefined();

    // Minor #7a: numeric retryAfter in extractAcceptedAsyncReceipt
    expect(
      extractAcceptedAsyncReceipt(undefined, 'ACCEPTED_ASYNC', {
        code: 'ACCEPTED_ASYNC',
        location: 'https://api.billing.example/jobs/9',
        retryAfter: 45,
      }),
    ).toEqual({
      isAcceptedAsync: true,
      location: 'https://api.billing.example/jobs/9',
      retryAfter: '45',
    });
    expect(
      extractAcceptedAsyncReceipt(undefined, 'ACCEPTED_ASYNC', {
        retryAfter: Number.NaN,
      }).retryAfter,
    ).toBeUndefined();

    // Minor #7b: ExecutionMoment moment === 5 amber badge for ACCEPTED_ASYNC
    const execRender = render(
      <ExecutionMoment
        request="Chạy hóa đơn"
        steps={[
          {
            id: 's1',
            tool: 'ext.billing.create_invoice',
            description: 'Tạo hóa đơn ngoài',
            status: 'unknown',
            errorCode: 'ACCEPTED_ASYNC',
            errorDetails: { code: 'ACCEPTED_ASYNC', deliveryState: 'accepted_async' },
          },
        ]}
        planSteps={[{ id: 's1', tool: 'ext.billing.create_invoice', description: 'Tạo hóa đơn ngoài', args: {} }]}
        stepPolicies={{ s1: billingWritePolicy }}
        bindings={{ [restBinding.bindingKey]: restBinding }}
        destination={(s, labels) => resourceDestination(s, labels, planFallbackOrigin)}
      />,
    );
    const badge = document.getElementById('exec-badge-1')!;
    expect(badge).toHaveTextContent('Đã tiếp nhận, chờ đối chiếu');
    expect(badge.className).toContain('bg-[#FEF8EC]');
    expect(badge.className).toContain('text-[#8A5300]');
    execRender.unmount();

    // Minor #7c: PreviewModal external rendering
    const crmPlan: ActivePlan = {
      id: 'plan-modal-ext',
      summary: 'Modal preview',
      steps: [
        {
          id: 'step_crm',
          tool: 'ext.crm.get_customer',
          description: 'Tra cứu CRM',
          args: { customerEmail: 'vip@acme.example', apiKey: 'secret-inline-arg' },
        },
      ],
      connections: {
        bindings: { [mcpBinding.bindingKey]: mcpBinding },
        stepPolicies: { step_crm: readPolicy },
      },
    };
    render(
      <PreviewModal
        step={crmPlan.steps[0]}
        services={[]}
        plan={crmPlan}
        destination={(s, labels) => resourceDestination(s, labels, crmPlan)}
        onClose={vi.fn()}
      />,
    );
    expect(document.getElementById('preview-service-tag')).toHaveTextContent('Northwind CRM');
    expect(screen.getByTestId('external-tool-preview')).toHaveTextContent(
      'MCP https://mcp.northwind.example/stream · get_customer',
    );
    expect(screen.getByTestId('external-read-approval-banner')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('secret-inline-arg');
  });

  it('Final Fix Wave (#1): RecoveryMoment <details> (Chi tiết để đối chiếu) redacts secret-named keys and credential-bearing URLs in args and resolved $ref/$template outputs while preserving safe IDs/URLs', () => {
    const recoverySnapshot: ExecutionSnapshot = {
      plan: {
        id: 'plan-recovery-redact',
        convId: 'conv-recovery-redact',
        status: 'partial',
        summary: 'Đối soát thẻ và gọi connector ngoài',
        steps: [
          {
            id: 'step_0',
            tool: 'trello.create_card',
            description: 'Tạo thẻ Trello',
            args: { listId: 'list_1', title: 'Task' },
          },
          {
            id: 'step_1',
            tool: 'ext.crm.get_customer',
            description: 'Cập nhật CRM theo thẻ đã tạo',
            args: {
              cardId: { $ref: 'step_0.output.id' },
              safeUrl: { $ref: 'step_0.output.url' },
              resolvedPayload: { $ref: 'step_0.output' },
              note: { $template: 'Đối chiếu: ${step_0.output.secretLink} và ${step_0.output.url}' },
              apiKey: 'inline-apiKey-val',
              api_key: 'inline-api_key-val',
              access_token: 'inline-access_token-val',
              authorization: 'Bearer inline-authorization-val',
              password: 'inline-password-val',
              credentialId: 'inline-credentialId-val',
              url: 'https://user:argpass@api.example/hook?token=arg_leak&tab=info#sec',
              callbackUrl: 'https://user:cbpass@hooks.example/cb?api_key=cb_leak&mode=1',
            },
          },
        ],
        connections: {
          bindings: { [mcpBinding.bindingKey]: mcpBinding },
          stepPolicies: { step_1: writePolicyWithGetVerb },
        },
      },
      execution: { status: 'partial', pausedStepId: 'step_1' },
      steps: [
        {
          stepId: 'step_0',
          tool: 'trello.create_card',
          status: 'succeeded',
          output: {
            id: 'saved-browser-card',
            url: 'https://trello.com/c/saved-browser',
            apiKey: 'output-apiKey-val',
            api_key: 'output-api_key-val',
            access_token: 'output-access_token-val',
            authorization: 'Bearer output-authorization-val',
            password: 'output-password-val',
            credentialId: 'output-credentialId-val',
            secretLink: 'https://user:outpass@out.example/items/9?access_token=out_leak&view=1#frag',
            nested: {
              url: 'https://user:nestedpass@nested.example/r?api_key=nested_leak&ok=true',
            },
          },
        },
        {
          stepId: 'step_1',
          tool: 'ext.crm.get_customer',
          status: 'unknown',
          error: { message: 'Interrupted' },
        },
      ],
      recoveryActions: ['stop'],
    };

    render(
      <RecoveryMoment
        moment={8}
        snapshot={recoverySnapshot}
        steps={[
          {
            id: 'step_0',
            tool: 'trello.create_card',
            description: 'Tạo thẻ Trello',
            status: 'succeeded',
            output: { id: 'saved-browser-card', url: 'https://trello.com/c/saved-browser' },
          },
          {
            id: 'step_1',
            tool: 'ext.crm.get_customer',
            description: 'Cập nhật CRM theo thẻ đã tạo',
            status: 'unknown',
            error: 'Interrupted',
          },
        ]}
        services={[]}
        controls={{
          busy: false,
          error: null,
          onRetry: vi.fn(),
          onSkip: vi.fn(),
          onStop: vi.fn(),
          onContinue: vi.fn(),
          onEdit: vi.fn(),
        }}
      />,
    );

    const summary = screen.getByText('Chi tiết để đối chiếu');
    fireEvent.click(summary);
    const detailsEl = summary.closest('details')!;
    const pre = detailsEl.querySelector('pre')!;
    expect(pre).not.toBeNull();
    const text = pre.textContent ?? '';

    // Safe non-secret IDs and URLs remain intact
    expect(text).toContain('saved-browser-card');
    expect(text).toContain('https://trello.com/c/saved-browser');
    expect(text).toContain('https://api.example/hook?tab=info');
    expect(text).toContain('https://hooks.example/cb?mode=1');
    expect(text).toContain('https://out.example/items/9?view=1');
    expect(text).toContain('https://nested.example/r?ok=true');

    // Secret keys and values from both planStep.args and resolved $ref/$template outputs are stripped/redacted
    for (const leaked of [
      'apiKey',
      'api_key',
      'access_token',
      'authorization',
      'password',
      'credentialId',
      'inline-apiKey-val',
      'inline-api_key-val',
      'inline-access_token-val',
      'inline-authorization-val',
      'inline-password-val',
      'inline-credentialId-val',
      'output-apiKey-val',
      'output-api_key-val',
      'output-access_token-val',
      'output-authorization-val',
      'output-password-val',
      'output-credentialId-val',
      'argpass',
      'cbpass',
      'outpass',
      'nestedpass',
      'arg_leak',
      'cb_leak',
      'out_leak',
      'nested_leak',
    ]) {
      expect(text).not.toContain(leaked);
    }
  });
});
