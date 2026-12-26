import { describe, it, expect } from 'vitest';
import {
  evaluateJobReadiness,
  CORE_JOBS,
} from '../../src/services/job-readiness';
import type { ServiceInfo } from '../../src/types';

describe('Job Readiness Evaluation (FLOW-04)', () => {
  it('defines the 6 core jobs with required services and metadata', () => {
    expect(CORE_JOBS).toHaveLength(6);
    const ids = CORE_JOBS.map((j) => j.id);
    expect(ids).toEqual(['OFF-02', 'OFF-03', 'PM-01', 'PM-03', 'DEV-02', 'DEV-04']);
  });

  it('does NOT mark a 9-service playbook as ready when only 2 services are connected', () => {
    const services: ServiceInfo[] = [
      { id: 'mycalendar', name: 'Google Calendar', configured: true, connected: true, connectionStatus: 'healthy' },
      { id: 'myslack', name: 'Slack', configured: true, connected: true, connectionStatus: 'healthy' },
      { id: 'mysheets', name: 'Google Sheets', configured: false, connected: false, connectionStatus: 'unconfigured' },
      { id: 'github', name: 'GitHub', configured: false, connected: false, connectionStatus: 'unconfigured' },
      { id: 'trello', name: 'Trello', configured: false, connected: false, connectionStatus: 'unconfigured' },
      { id: 'myjira', name: 'Jira', configured: false, connected: false, connectionStatus: 'unconfigured' },
      { id: 'notion', name: 'Notion', configured: false, connected: false, connectionStatus: 'unconfigured' },
      { id: 'gmail', name: 'Gmail', configured: false, connected: false, connectionStatus: 'unconfigured' },
      { id: 'telegram', name: 'Telegram', configured: false, connected: false, connectionStatus: 'unconfigured' },
    ];

    const nineServiceReqs = ['calendar', 'jira', 'github', 'trello', 'notion', 'sheets', 'gmail', 'telegram', 'slack'];
    const readiness = evaluateJobReadiness(nineServiceReqs, services);

    expect(readiness.status).toBe('needs_connection');
    expect(readiness.missingServices.length).toBe(7);
    expect(readiness.isReady).toBe(false);
  });

  it('marks OFF-03 as ready when Sheets and Slack are fully configured and healthy', () => {
    const services: ServiceInfo[] = [
      {
        id: 'mysheets',
        name: 'Google Sheets',
        configured: true,
        connected: true,
        connectionStatus: 'healthy',
        tools: ['mysheets.read_sheet', 'mysheets.list_spreadsheets'],
      },
      {
        id: 'myslack',
        name: 'Slack',
        configured: true,
        connected: true,
        connectionStatus: 'healthy',
        tools: ['myslack.chat_postMessage'],
      },
    ];

    const off03Job = CORE_JOBS.find((j) => j.id === 'OFF-03')!;
    const readiness = evaluateJobReadiness(off03Job.requiredServices, services);

    expect(readiness.status).toBe('ready');
    expect(readiness.isReady).toBe(true);
    expect(readiness.missingServices).toHaveLength(0);
  });

  it('reports needs_reauth when an existing connection is unhealthy or expired', () => {
    const services: ServiceInfo[] = [
      {
        id: 'github',
        name: 'GitHub',
        configured: true,
        connected: false,
        connectionStatus: 'unhealthy',
      },
      {
        id: 'myslack',
        name: 'Slack',
        configured: true,
        connected: true,
        connectionStatus: 'healthy',
      },
    ];

    const dev02Job = CORE_JOBS.find((j) => j.id === 'DEV-02')!;
    const readiness = evaluateJobReadiness(dev02Job.requiredServices, services);

    expect(readiness.status).toBe('needs_reauth');
    expect(readiness.isReady).toBe(false);
    expect(readiness.unhealthyServices).toContain('github');
  });

  it('reports needs_resource when a connected service lacks selected resources', () => {
    const services: ServiceInfo[] = [
      {
        id: 'trello',
        name: 'Trello',
        configured: true,
        connected: true,
        connectionStatus: 'healthy',
        personalStatus: 'needs_scope',
      },
      {
        id: 'myslack',
        name: 'Slack',
        configured: true,
        connected: true,
        connectionStatus: 'healthy',
      },
    ];

    const pm01Job = CORE_JOBS.find((j) => j.id === 'PM-01')!;
    const readiness = evaluateJobReadiness(pm01Job.requiredServices, services);

    expect(readiness.status).toBe('needs_resource');
    expect(readiness.isReady).toBe(false);
    expect(readiness.missingResourceServices).toContain('trello');
  });

  it('marks OFF-02 ready when Calendar and Gmail are connected and Sheets is authenticated without a spreadsheet', () => {
    const services: ServiceInfo[] = [
      { id: 'mycalendar', name: 'Calendar', configured: true, connected: true, connectionStatus: 'healthy', personalStatus: 'connected' },
      { id: 'gmail', name: 'Gmail', configured: true, connected: true, connectionStatus: 'healthy', personalStatus: 'connected' },
      {
        id: 'mysheets',
        name: 'Google Sheets',
        configured: false,
        connected: false,
        connectionStatus: 'unconfigured',
        personalStatus: 'scope_required',
        statusReason: 'Đã xác thực Google nhưng chưa chọn bảng tính được phép dùng.',
      },
    ];
    const job = CORE_JOBS.find((item) => item.id === 'OFF-02')!;
    const readiness = evaluateJobReadiness(job.requiredServices, services, job.scopeOptionalServices);

    expect(job.scopeOptionalServices).toEqual(['mysheets']);
    expect(readiness.status).toBe('ready');
    expect(readiness.isReady).toBe(true);
  });

  it('keeps OFF-03 blocked when Sheets is authenticated but no spreadsheet is selected', () => {
    const services: ServiceInfo[] = [
      {
        id: 'mysheets',
        name: 'Google Sheets',
        configured: false,
        connected: false,
        connectionStatus: 'unconfigured',
        personalStatus: 'scope_required',
      },
      { id: 'slack', name: 'Slack', configured: true, connected: true, connectionStatus: 'healthy' },
    ];
    const job = CORE_JOBS.find((item) => item.id === 'OFF-03')!;
    const readiness = evaluateJobReadiness(job.requiredServices, services, job.scopeOptionalServices);

    expect(readiness.isReady).toBe(false);
  });

  it('prefers configured personal mycalendar/mysheets over earlier unconfigured legacy calendar/sheets entries and treats unchecked shared slack as ready', () => {
    const services: ServiceInfo[] = [
      { id: 'calendar', name: 'Google Calendar', configured: false, connected: false, connectionStatus: 'unconfigured' },
      { id: 'sheets', name: 'Google Sheets', configured: false, connected: false, connectionStatus: 'unconfigured' },
      { id: 'slack', name: 'Slack', configured: true, connected: false, connectionStatus: 'unchecked', allowedScope: ['C123'] },
      { id: 'trello', name: 'Trello', configured: true, connected: true, connectionStatus: 'healthy', personalStatus: 'connected', allowedScope: ['B123'] },
      { id: 'mycalendar', name: 'Google Calendar của bạn', configured: true, connected: true, connectionStatus: 'healthy', personalStatus: 'connected', allowedScope: ['primary'] },
    ];

    const pm01Job = CORE_JOBS.find((j) => j.id === 'PM-01')!;
    const pm01Readiness = evaluateJobReadiness(pm01Job.requiredServices, services);
    expect(pm01Readiness.status).toBe('ready');
    expect(pm01Readiness.isReady).toBe(true);

    const off02Job = CORE_JOBS.find((j) => j.id === 'OFF-02')!;
    const off02Readiness = evaluateJobReadiness(off02Job.requiredServices, services);
    expect(off02Readiness.missingServices).toEqual(['mysheets', 'gmail']);
    expect(off02Readiness.ctaLabel).toBe('Kết nối Google Sheets, Gmail');
  });

  it('P3-03: reports temporarily_unavailable for DEV-02 when GitHub lookup fails transiently, recovers when healthy, and prioritizes missing Slack', () => {
    const dev02Job = CORE_JOBS.find((j) => j.id === 'DEV-02')!;
    const tempGithub: ServiceInfo = {
      id: 'github',
      name: 'GitHub',
      configured: true,
      connected: false,
      connectionStatus: 'unhealthy',
      personalStatus: 'temporarily_unavailable',
      allowedScope: [],
    };
    const healthySlack: ServiceInfo = {
      id: 'slack',
      name: 'Slack',
      configured: true,
      connected: true,
      connectionStatus: 'healthy',
      allowedScope: ['C123'],
    };

    const outageReadiness = evaluateJobReadiness(dev02Job.requiredServices, [healthySlack, tempGithub]);
    expect(outageReadiness).toMatchObject({
      status: 'temporarily_unavailable',
      isReady: false,
      missingServices: [],
      unhealthyServices: [],
      missingResourceServices: [],
      ctaLabel: 'Kiểm tra GitHub',
      ctaPath: '/settings#github',
    });

    // When GitHub recovers -> ready
    const recoveredReadiness = evaluateJobReadiness(dev02Job.requiredServices, [
      healthySlack,
      {
        id: 'github',
        name: 'GitHub',
        configured: true,
        connected: true,
        connectionStatus: 'healthy',
        personalStatus: 'connected',
        allowedScope: ['nhom/ati'],
      },
    ]);
    expect(recoveredReadiness.status).toBe('ready');
    expect(recoveredReadiness.isReady).toBe(true);

    // Regular unhealthy without temporarily_unavailable still yields needs_reauth
    const regularUnhealthy = evaluateJobReadiness(dev02Job.requiredServices, [
      healthySlack,
      {
        id: 'github',
        name: 'GitHub',
        configured: true,
        connected: false,
        connectionStatus: 'unhealthy',
      },
    ]);
    expect(regularUnhealthy.status).toBe('needs_reauth');

    // When Slack is unconnected while GitHub is temporarily_unavailable -> prioritizes missing Slack without putting GitHub in missingServices
    const slackMissing = evaluateJobReadiness(dev02Job.requiredServices, [
      { id: 'slack', name: 'Slack', configured: false, connected: false, connectionStatus: 'unconfigured' },
      tempGithub,
    ]);
    expect(slackMissing.status).toBe('needs_connection');
    expect(slackMissing.missingServices).toEqual(['slack']);
    expect(slackMissing.ctaLabel).toBe('Kết nối Slack');
  });
});
