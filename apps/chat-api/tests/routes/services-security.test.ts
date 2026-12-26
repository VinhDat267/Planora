import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { generateAccessToken, generateTokens } from '../../src/auth/jwt.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { decryptCredentials, encryptCredentials, StepError } from '@wap/tool-adapters';
import { getConfiguredToolCatalog, getToolCatalogFor } from '../../src/services/registered-services.js';
import { createServicesRoutes } from '../../src/routes/services-routes.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';

const secret = 'service-route-secret-at-least-32-chars';
const key = 'test-only-encryption-key-with-32bytes';
const token = generateTokens({ id: 'user-a', email: 'a@example.test', name: 'A' }, secret).accessToken;

describe('service credential and health boundary', () => {
  it('returns the saved allowlist when listing services', async () => {
    const config = encryptCredentials({ botToken: 'xoxb-k', allowedScope: { channels: ['C1', 'C2'] } }, key);
    const app = createApp({ jwtSecret: secret, credentialRepo: {
      getCredentials: async (service: string) => service === 'slack' ? { config } : null,
    } as any, encryptionKey: key });
    const response = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
    expect(response.body.services.find((service: any) => service.id === 'slack').allowedScope).toEqual(['C1', 'C2']);
  });
  it('encrypts credentials and stores allowed scope inside encrypted team config', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: 'cred', service: 'slack' }], rowCount: 1 });
    const repo = new CredentialRepo({ query, connect: async () => ({ query, release: () => undefined }) } as any);
    const app = createApp({ jwtSecret: secret, credentialRepo: repo, encryptionKey: key, serviceAdminUserIds: ['user-a'] });
    const response = await request(app).post('/api/services/slack/credentials')
      .set('Authorization', `Bearer ${token}`)
      .send({ credentials: { botToken: 'xoxb-secret' }, allowedScope: ['C1'] });
    expect(response.status).toBe(200);
    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO service_credentials'));
    expect(insert).toBeDefined();
    expect(insert![1][1]).toBeNull();
    expect(insert![1][2]).toMatch(/^v1:/);
    expect(JSON.stringify(insert![1])).not.toContain('xoxb-secret');
    expect(decryptCredentials(insert![1][2], key)).toEqual({ botToken: 'xoxb-secret', allowedScope: { channels: ['C1'] } });
  });

  it('does not let any authenticated team member overwrite shared credentials', async () => {
    const saveCredentials = vi.fn();
    const app = createApp({ jwtSecret: secret, credentialRepo: { saveCredentials } as any, encryptionKey: key, serviceAdminUserIds: ['other-admin'] });
    const response = await request(app).post('/api/services/slack/credentials')
      .set('Authorization', `Bearer ${token}`)
      .send({ credentials: { botToken: 'xoxb-test-only' }, allowedScope: ['C1'] });
    expect(response.status).toBe(403);
    expect(saveCredentials).not.toHaveBeenCalled();
  });

  it('reports healthy only after a provider read confirms credentials', async () => {
    const config = encryptCredentials({ botToken: 'xoxb-test-only', allowedScope: { slackChannelIds: ['C1'] } }, key);
    const repo = { getCredentials: async () => ({ config, service: 'slack' }) };
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: 'invalid_auth' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, user_id: 'U1' }), { status: 200 }));
    const app = createApp({ jwtSecret: secret, credentialRepo: repo as any, encryptionKey: key, serviceFetchFn: fetchFn });
    const first = await request(app).post('/api/services/slack/test').set('Authorization', `Bearer ${token}`);
    expect(first.status).not.toBe(200);
    expect(first.body.status).not.toBe('healthy');
    const second = await request(app).post('/api/services/slack/test').set('Authorization', `Bearer ${token}`);
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('healthy');
    expect(second.body.latencyMs).toBeGreaterThanOrEqual(0);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('lists Notion configuration and verifies a saved token with a read-only request', async () => {
    const db1 = '00000000-0000-0000-0000-000000000001';
    const config = encryptCredentials({ token: 'notion-test-token', allowedScope: { databases: [db1] } }, key);
    const repo = { getCredentials: async (service: string) => service === 'notion' ? { config } : null };
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ object: 'database', id: db1, title: [{ plain_text: 'Fixture' }] }), { status: 200 }));
    const app = createApp({ jwtSecret: secret, credentialRepo: repo as any, encryptionKey: key, serviceFetchFn: fetchFn });
    const listed = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(listed.status).toBe(200);
    const notion = listed.body.services.find((service: any) => service.id === 'notion');
    expect(notion).toMatchObject({ allowedScope: [db1], connected: false, scopeKey: 'databases' });
    expect(notion.credentialFields).toEqual([{ key: 'token', label: expect.any(String), type: 'password' }]);

    const rejected = await request(app).post('/api/services/notion/test').set('Authorization', `Bearer ${token}`);
    expect(rejected.status).toBe(502);
    expect(rejected.body.status).toBe('unhealthy');
    const checked = await request(app).post('/api/services/notion/test').set('Authorization', `Bearer ${token}`);
    expect(checked.status).toBe(200);
    const [url, init] = fetchFn.mock.calls[1]!;
    expect(String(url)).toBe(`https://api.notion.com/v1/databases/${db1}`);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer notion-test-token');
    const afterCheck = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(afterCheck.body.services.find((service: any) => service.id === 'notion').connected).toBe(true);
  });

  it('stores only registered credential fields and a valid Notion database scope', async () => {
    const db1 = '00000000-0000-0000-0000-000000000001';
    const saveCredentials = vi.fn().mockResolvedValue({});
    const app = createApp({ jwtSecret: secret, credentialRepo: { saveCredentials } as any, encryptionKey: key, serviceAdminUserIds: ['user-a'] });
    const invalid = await request(app).post('/api/services/notion/credentials')
      .set('Authorization', `Bearer ${token}`)
      .send({ credentials: { token: 'notion-test-token' }, allowedScope: ['not-a-uuid'] });
    expect(invalid.status).toBe(400);
    expect(saveCredentials).not.toHaveBeenCalled();

    const saved = await request(app).post('/api/services/notion/credentials')
      .set('Authorization', `Bearer ${token}`)
      .send({ credentials: { token: 'notion-test-token', unwanted: 'discard-me' }, allowedScope: [` ${db1} `, db1] });
    expect(saved.status).toBe(200);
    const encrypted = saveCredentials.mock.calls[0]![1];
    expect(decryptCredentials(encrypted, key)).toEqual({ token: 'notion-test-token', allowedScope: { databases: [db1] } });
  });

  it('exposes live planner tools only for services with valid credentials and scope', async () => {
    const db1 = '00000000-0000-0000-0000-000000000001';
    const configured = encryptCredentials({ token: 'notion-test-token', allowedScope: { databases: [db1] } }, key);
    const unscoped = encryptCredentials({ botToken: 'xoxb-test', allowedScope: { channels: [] } }, key);
    const repo = { getCredentials: async (service: string) => service === 'notion' ? { config: configured } : service === 'slack' ? { config: unscoped } : null };
    const catalog = await getConfiguredToolCatalog(repo as any, key);
    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.every((tool) => tool.service === 'notion')).toBe(true);
    expect(catalog.some((tool) => tool.name === 'notion.create_page')).toBe(true);
  });

  it('still lists services when one shared credential cannot be decrypted with the current key', async () => {
    const db1 = '00000000-0000-0000-0000-000000000001';
    // Row written by a server started with a different ENCRYPTION_KEY: AES-GCM auth fails on read.
    const foreign = encryptCredentials({ token: 'notion-test-token', allowedScope: { databases: [db1] } }, 'another-encryption-key-of-32-bytes!');
    const readable = encryptCredentials({ botToken: 'xoxb-k', allowedScope: { channels: ['C1'] } }, key);
    const app = createApp({ jwtSecret: secret, credentialRepo: {
      getCredentials: async (service: string) => service === 'notion' ? { config: foreign } : service === 'slack' ? { config: readable } : null,
    } as any, encryptionKey: key });
    const response = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
    const notion = response.body.services.find((service: any) => service.id === 'notion');
    expect(notion).toMatchObject({ configured: false, connected: false, connectionStatus: 'unconfigured', allowedScope: [] });
    expect(JSON.stringify(response.body)).not.toContain('notion-test-token');
    const slack = response.body.services.find((service: any) => service.id === 'slack');
    expect(slack).toMatchObject({ configured: true, allowedScope: ['C1'] });
  });

  it('reports personalStatus as scope_required when Trello/GitHub/Telegram OAuth is active with 0 selected boards/repos/chats, and connected when scope exists', async () => {
    const trelloConfig = encryptCredentials({ refreshToken: 'rt-1', username: 'vinhnguyndt1' }, key);
    const githubConfig = encryptCredentials({ accessToken: 'gho-1', login: 'vinhgh' }, key);
    const telegramNoChats = encryptCredentials({ telegramUserId: '111', username: 'vinhtg', selectedChats: [] }, key);

    let trelloBoards: Array<{ boardId: string; boardName: string }> = [];
    let githubRepos: Array<{ repoId: string; fullName: string }> = [];
    let telegramCredConfig = telegramNoChats;

    const app = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
        getPersonalConnectionStatus: async (service: string) => {
          if (service === 'trello') return { id: 'c-trello', status: 'active', config: trelloConfig, updated_at: new Date() };
          if (service === 'github') return { id: 'c-github', status: 'active', config: githubConfig, updated_at: new Date() };
          if (service === 'telegram') return { id: 'c-tg', status: 'active', config: telegramCredConfig, updated_at: new Date() };
          return null;
        },
      } as any,
      encryptionKey: key,
      trelloTeamRepo: {
        get: async () => ({ boards: trelloBoards }),
      } as any,
      githubTeamRepo: {
        get: async () => ({ repos: githubRepos }),
      } as any,
    });

    // 1. 0 boards / repos / chats -> scope_required
    const resEmpty = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(resEmpty.status).toBe(200);
    const trelloEmpty = resEmpty.body.services.find((s: any) => s.id === 'trello');
    const githubEmpty = resEmpty.body.services.find((s: any) => s.id === 'github');
    const telegramEmpty = resEmpty.body.services.find((s: any) => s.id === 'telegram');
    expect(trelloEmpty).toMatchObject({ personalStatus: 'scope_required', username: 'vinhnguyndt1', allowedScope: [] });
    expect(githubEmpty).toMatchObject({ personalStatus: 'scope_required', username: 'vinhgh', allowedScope: [] });
    expect(telegramEmpty).toMatchObject({ personalStatus: 'scope_required', username: 'vinhtg', allowedScope: [] });

    // 2. Boards / repos / chats configured -> connected with allowedScope populated
    trelloBoards = [{ boardId: 'b-123', boardName: 'Sprint 1' }];
    githubRepos = [{ repoId: 'r-1', fullName: 'ati/wap-v3' }];
    telegramCredConfig = encryptCredentials(
      { telegramUserId: '111', username: 'vinhtg', selectedChats: [{ chatId: '111', title: 'Private', type: 'private' }] },
      key
    );

    const resScoped = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(resScoped.status).toBe(200);
    const trelloScoped = resScoped.body.services.find((s: any) => s.id === 'trello');
    const githubScoped = resScoped.body.services.find((s: any) => s.id === 'github');
    const telegramScoped = resScoped.body.services.find((s: any) => s.id === 'telegram');
    expect(trelloScoped).toMatchObject({ personalStatus: 'connected', username: 'vinhnguyndt1', allowedScope: ['b-123'] });
    expect(githubScoped).toMatchObject({ personalStatus: 'connected', username: 'vinhgh', allowedScope: ['ati/wap-v3'] });
    expect(telegramScoped).toMatchObject({ personalStatus: 'connected', username: 'vinhtg', allowedScope: ['111'] });
    expect(telegramEmpty.tools).toEqual(['telegram.list_chats', 'telegram.send_message']);
    expect(telegramScoped.tools).toContain('telegram.read_messages');
  });

  it('still returns 200 on GET /api/services when trelloTeamRepo.get or githubTeamRepo.get rejects with a DB error', async () => {
    const trelloConfig = encryptCredentials({ refreshToken: 'rt-1', username: 'vinhnguyndt1' }, key);
    const githubConfig = encryptCredentials({ accessToken: 'gho-1', login: 'vinhgh' }, key);

    const app = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
        getPersonalConnectionStatus: async (service: string) => {
          if (service === 'trello') return { id: 'c-trello', status: 'active', config: trelloConfig, updated_at: new Date() };
          if (service === 'github') return { id: 'c-github', status: 'active', config: githubConfig, updated_at: new Date() };
          return null;
        },
      } as any,
      encryptionKey: key,
      trelloTeamRepo: {
        get: async () => {
          throw new Error('DB connection error reading trello_team_scope');
        },
      } as any,
      githubTeamRepo: {
        get: async () => {
          throw new Error('DB connection error reading github_team_scope');
        },
      } as any,
    });

    const res = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const trello = res.body.services.find((s: any) => s.id === 'trello');
    const github = res.body.services.find((s: any) => s.id === 'github');
    expect(trello).toMatchObject({ personalStatus: 'scope_required', username: 'vinhnguyndt1', allowedScope: [] });
    expect(github).toMatchObject({ personalStatus: 'scope_required', username: 'vinhgh', allowedScope: [] });
  });

  it('logs a warning without leaking secrets and skips undecryptable credentials in getConfiguredToolCatalog and getToolCatalogFor while preserving healthy services', async () => {
    const foreignKey = 'another-encryption-key-of-32-bytes!';
    const foreignNotion = encryptCredentials(
      { token: 'ntn_secret_token_999', allowedScope: { databases: ['00000000-0000-0000-0000-000000000001'] } },
      foreignKey,
    );
    const healthySlack = encryptCredentials(
      { botToken: 'xoxb-healthy-token', allowedScope: { channels: ['C01234567'] } },
      key,
    );
    const foreignGmail = encryptCredentials(
      { refreshToken: 'rt-gmail-secret', email: 'a@example.test' },
      foreignKey,
    );
    const healthyMyCal = encryptCredentials(
      {
        refreshToken: 'rt-cal-valid',
        email: 'a@example.test',
        selectedCalendars: [{ id: 'primary', summary: 'Primary' }],
        allowedScope: { calendars: ['primary'] },
      },
      key,
    );

    const repo = {
      getCredentials: async (service: string) => {
        if (service === 'notion') return { config: foreignNotion };
        if (service === 'slack') return { config: healthySlack };
        return null;
      },
      getPersonalCredentials: async (service: string) => {
        if (service === 'gmail') return { id: 'c-gmail', status: 'active', config: foreignGmail };
        if (service === 'mycalendar') return { id: 'c-mycal', status: 'active', config: healthyMyCal };
        return null;
      },
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const catalog = await getToolCatalogFor(repo as any, key, {
        userId: 'user-a',
        gmailEnabled: true,
        mycalendarEnabled: true,
      });

      const services = new Set(catalog.map((t) => t.service));
      expect(services.has('slack')).toBe(true);
      expect(services.has('mycalendar')).toBe(true);
      expect(services.has('notion')).toBe(false);
      expect(services.has('gmail')).toBe(false);

      const warnText = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(warnText).toContain('notion');
      expect(warnText).toContain('gmail');
      expect(warnText).not.toContain('ntn_secret_token_999');
      expect(warnText).not.toContain('rt-gmail-secret');
      expect(warnText).not.toContain(foreignNotion);
      expect(warnText).not.toContain(foreignGmail);
      expect(warnText).not.toContain(key);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('reports Notion OAuth personalStatus, allowedScope, and NOTION_OAUTH_TOOLS when shared Notion is unconfigured (1h)', async () => {
    const db1 = '00000000-0000-0000-0000-000000000001';
    let activeRow: any = {
      id: 'n-conn-1',
      userId: 'user-a',
      status: 'active',
      encryptedToken: 'v1:encrypted-token',
      workspaceId: 'ws-1',
      workspaceName: 'Acme Notion',
      botId: 'bot-1',
      selectedDatabases: [{ id: db1, title: 'Tasks' }],
    };

    const app = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
        getPersonalConnectionStatus: async () => null,
      } as any,
      encryptionKey: key,
      notionConnectionRepo: {
        getActive: async () => activeRow,
      } as any,
    });

    const resConnected = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(resConnected.status).toBe(200);
    const notionConnected = resConnected.body.services.find((s: any) => s.id === 'notion');
    expect(notionConnected).toMatchObject({
      connection: 'personal',
      configured: true,
      connected: true,
      connectionStatus: 'healthy',
      personalStatus: 'connected',
      allowedScope: [db1],
    });
    expect(notionConnected.tools).toEqual(
      expect.arrayContaining(['notion.create_page', 'notion.get_page', 'notion.update_page']),
    );

    activeRow = { ...activeRow, selectedDatabases: [] };
    const resScopeRequired = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    const notionScope = resScopeRequired.body.services.find((s: any) => s.id === 'notion');
    expect(notionScope).toMatchObject({
      connected: false,
      personalStatus: 'scope_required',
      allowedScope: [],
    });

    activeRow = { ...activeRow, status: 'reconnect_required' };
    const resReconnect = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    const notionReconnect = resReconnect.body.services.find((s: any) => s.id === 'notion');
    expect(notionReconnect).toMatchObject({
      connected: false,
      personalStatus: 'reconnect_required',
      allowedScope: [],
    });

    // Active row with missing encrypted secret must also fail closed to reconnect_required (never synthesize '{}')
    const { encryptedToken: _omitted, ...rowWithoutSecret } = activeRow;
    activeRow = { ...rowWithoutSecret, status: 'active' };
    const resMissingSecret = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    const notionMissingSecret = resMissingSecret.body.services.find((s: any) => s.id === 'notion');
    expect(notionMissingSecret).toMatchObject({
      connected: false,
      personalStatus: 'reconnect_required',
      allowedScope: [],
    });
  });

  it('AUD-W2-04: does not report myjira as connected/healthy or leak raw cloudIds in Personal Mode', async () => {
    let jiraConnected = true;
    const app = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
      } as any,
      encryptionKey: key,
      sessionRepo: {
        findActiveUser: async () => ({ id: 'user-a', email: 'a@example.test', name: 'A', sid: '00000000-0000-0000-0000-000000000001' }),
      } as any,
      states: {} as any,
      jira: {
        enabled: true,
        oauth: {
          clientId: 'cid',
          clientSecret: 'csec',
          redirectUri: 'http://localhost:5174/cb',
        },
        repo: {
          getConnectionStatus: async () => ({
            connected: jiraConnected,
            connectionState: jiraConnected ? 'connected' : 'not_connected',
            sites: jiraConnected ? [{ cloudId: 'raw-cloud-id-secret', name: 'Secret Site', url: 'https://secret.atlassian.net' }] : [],
          }),
        } as any,
        tokens: {} as any,
      },
    });

    // Personal mode (no X-Workspace-Id / mode !== 'organization') with identity connected
    const sidToken = generateAccessToken(
      { id: 'user-a', email: 'a@example.test', name: 'A' },
      secret,
      '00000000-0000-0000-0000-000000000001',
    ).accessToken;
    const resPersonalConnected = await request(app).get('/api/services').set('Authorization', `Bearer ${sidToken}`);
    expect(resPersonalConnected.status).toBe(200);
    const myjiraPersonal = resPersonalConnected.body.services.find((s: any) => s.id === 'myjira');
    expect(myjiraPersonal).toMatchObject({
      connected: false,
      configured: false,
      connectionStatus: 'needs_scope',
      personalStatus: 'scope_required',
      allowedScope: [],
    });
    expect(JSON.stringify(myjiraPersonal)).not.toContain('raw-cloud-id-secret');

    // Personal mode when not connected
    jiraConnected = false;
    const resPersonalUnconnected = await request(app).get('/api/services').set('Authorization', `Bearer ${sidToken}`);
    const myjiraUnconnected = resPersonalUnconnected.body.services.find((s: any) => s.id === 'myjira');
    expect(myjiraUnconnected).toMatchObject({
      connected: false,
      configured: false,
      connectionStatus: 'unconfigured',
      allowedScope: [],
    });
    expect(myjiraUnconnected.personalStatus).toBeUndefined();
  });

  it('verifies live GitHub repo membership when githubOAuthClient and githubTokens are provided (2e)', async () => {
    const githubConfig = encryptCredentials({ accessToken: 'gho-live', login: 'octocat' }, key);
    let callerRepos: Array<{ id?: string; fullName: string; member?: boolean }> = [];
    let tokenError: Error | null = null;
    const seenTokenSignals: Array<AbortSignal | undefined> = [];
    const seenRepoSignals: Array<AbortSignal | undefined> = [];

    const app = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
        getPersonalConnectionStatus: async (service: string) =>
          service === 'github' ? { id: 'c-gh', status: 'active', config: githubConfig, updated_at: new Date() } : null,
      } as any,
      encryptionKey: key,
      githubTeamRepo: {
        get: async () => ({ repos: [{ repoId: 'r-1', fullName: 'org/private-repo' }] }),
      } as any,
      githubTokens: {
        forConnection: () => ({
          getAccessToken: async (opts?: { signal?: AbortSignal }) => {
            seenTokenSignals.push(opts?.signal);
            if (tokenError) throw tokenError;
            return 'gho-live';
          },
        }),
      } as any,
      githubOAuthClient: {
        repos: async (_accessToken: string, signal?: AbortSignal) => {
          seenRepoSignals.push(signal);
          return callerRepos;
        },
      } as any,
    });

    // 0 accessible repos -> needs_membership, connected: false, connectionStatus: 'needs_scope'
    const resNoAccess = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    expect(resNoAccess.status).toBe(200);
    const ghNoAccess = resNoAccess.body.services.find((s: any) => s.id === 'github');
    expect(ghNoAccess).toMatchObject({
      connected: false,
      configured: false,
      connectionStatus: 'needs_scope',
      personalStatus: 'needs_membership',
      allowedScope: [],
    });

    // Accessible repo -> connected: true, connectionStatus: 'healthy'
    callerRepos = [{ id: 'r-1', fullName: 'org/private-repo', member: true }];
    const resAccess = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    const ghAccess = resAccess.body.services.find((s: any) => s.id === 'github');
    expect(ghAccess).toMatchObject({
      connected: true,
      configured: true,
      connectionStatus: 'healthy',
      personalStatus: 'connected',
      allowedScope: ['org/private-repo'],
    });
    expect(seenTokenSignals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(seenRepoSignals.every((s) => s instanceof AbortSignal)).toBe(true);

    // AUTH_ERROR StepError(400) from GitHubTokenManager -> reconnect_required (never stay connected)
    tokenError = new StepError({ category: 'AUTH_ERROR', statusCode: 400, message: 'GitHub cần được kết nối lại.' });
    const resAuthError = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    const ghAuthError = resAuthError.body.services.find((s: any) => s.id === 'github');
    expect(ghAuthError).toMatchObject({
      connected: false,
      configured: false,
      connectionStatus: 'unconfigured',
      personalStatus: 'reconnect_required',
      allowedScope: [],
    });
  });

  it('P2-02: GitHub status matches runtime repository identity on /api/services (rejects swapped ID, rename, split rows, missing ID, member:false)', async () => {
    const githubConfig = encryptCredentials({ accessToken: 'gho-live', login: 'octocat' }, key);
    let scopedRepos: Array<{ repoId: string; fullName: string }> = [
      { repoId: '101', fullName: 'nhom/ati' },
    ];
    let liveRepos: Array<Record<string, unknown>> = [];

    const app = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
        getPersonalConnectionStatus: async (service: string) =>
          service === 'github'
            ? { id: 'c-gh-p202', status: 'active', config: githubConfig, updated_at: new Date() }
            : null,
      } as any,
      encryptionKey: key,
      githubTeamRepo: {
        get: async () => ({ repos: scopedRepos }),
      } as any,
      githubTokens: {
        forConnection: () => ({
          getAccessToken: async () => 'gho-live',
        }),
      } as any,
      githubOAuthClient: {
        repos: async () => liveRepos,
      } as any,
    });

    const driftCases: Array<{ label: string; live: Array<Record<string, unknown>> }> = [
      { label: 'swapped ID', live: [{ id: '999', fullName: 'nhom/ati', member: true }] },
      { label: 'renamed slug', live: [{ id: '101', fullName: 'nhom/new', member: true }] },
      {
        label: 'split across two rows',
        live: [
          { id: '999', fullName: 'nhom/ati', member: true },
          { id: '101', fullName: 'nhom/new', member: true },
        ],
      },
      { label: 'missing ID', live: [{ fullName: 'nhom/ati', member: true }] },
      { label: 'member false', live: [{ id: '101', fullName: 'nhom/ati', member: false }] },
    ];

    for (const drift of driftCases) {
      liveRepos = drift.live;
      const res = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
      expect(res.status, drift.label).toBe(200);
      const service = res.body.services.find((s: any) => s.id === 'github');
      expect(service, drift.label).toMatchObject({
        connected: false,
        personalStatus: 'needs_membership',
        connectionStatus: 'needs_scope',
        allowedScope: [],
      });
    }

    // Matching ID with case-only fullName difference + repoId/full_name alias -> connected
    liveRepos = [{ repoId: 101, full_name: 'NHOM/ATI', member: true }];
    const caseRes = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    const caseService = caseRes.body.services.find((s: any) => s.id === 'github');
    expect(caseService).toMatchObject({
      connected: true,
      personalStatus: 'connected',
      connectionStatus: 'healthy',
      allowedScope: ['nhom/ati'],
    });

    // Two scoped repos where one has swapped ID -> only valid repo remains in allowedScope
    scopedRepos = [
      { repoId: '101', fullName: 'nhom/ati' },
      { repoId: '102', fullName: 'nhom/valid' },
    ];
    liveRepos = [
      { id: '999', fullName: 'nhom/ati', member: true },
      { id: '102', fullName: 'nhom/valid', member: true },
    ];
    const partialRes = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
    const partialService = partialRes.body.services.find((s: any) => s.id === 'github');
    expect(partialService).toMatchObject({
      connected: true,
      personalStatus: 'connected',
      connectionStatus: 'healthy',
      allowedScope: ['nhom/valid'],
    });

    // Helper directly rejects member: false and preserves original scoped item references
    const { filterGitHubMemberRepos } = await import('../../src/services/github/repository-identity.js');
    const itemA = { repoId: '101', fullName: 'nhom/ati', name: 'ati' };
    const itemB = { repoId: '102', fullName: 'nhom/valid', name: 'valid' };
    const helperFiltered = filterGitHubMemberRepos(
      [itemA, itemB],
      [
        { id: '101', fullName: 'nhom/ati', member: false },
        { id: 102, fullName: 'NHOM/VALID', member: true },
      ],
    );
    expect(helperFiltered).toHaveLength(1);
    expect(helperFiltered[0]).toBe(itemB);
  });

  it('P3-03: GitHub transient lookup failures (503, 429, malformed, token network error, AbortSignal timeout) report temporarily_unavailable without stale scope or OAuth reauth, and recover cleanly', async () => {
    const { GitHubOAuthError } = await import('../../src/services/github/oauth-client.js');
    const githubConfig = encryptCredentials(
      { accessToken: 'ghu_secret_do_not_leak', login: 'octocat' },
      key,
    );
    const slackConfig = encryptCredentials(
      { botToken: 'xoxb-control-slack', allowedScope: { channels: ['C123'] } },
      key,
    );
    const markReconnectRequired = vi.fn().mockResolvedValue(true);

    let tokenBehavior: (signal?: AbortSignal) => Promise<string> = async () => 'ghu_secret_do_not_leak';
    let reposBehavior: (accessToken: string, signal?: AbortSignal) => Promise<any> = async () => [
      { id: '101', fullName: 'nhom/ati', member: true },
    ];
    let tokenCalls = 0;
    let repoCalls = 0;

    const app = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async (service: string) =>
          service === 'slack'
            ? { id: 'c-slack-ctrl', service: 'slack', status: 'active', config: slackConfig, updated_at: new Date() }
            : null,
        getPersonalCredentials: async () => null,
        getPersonalConnectionStatus: async (service: string) =>
          service === 'github'
            ? {
                id: 'c-gh-p3',
                status: 'active',
                config: githubConfig,
                updated_at: new Date('2026-12-26T00:00:00.503Z'),
              }
            : null,
        markReconnectRequired,
      } as any,
      encryptionKey: key,
      githubTeamRepo: {
        get: async () => ({ repos: [{ repoId: '101', fullName: 'nhom/ati' }] }),
      } as any,
      githubTokens: {
        forConnection: () => ({
          getAccessToken: async (opts?: { signal?: AbortSignal }) => {
            tokenCalls += 1;
            return tokenBehavior(opts?.signal);
          },
        }),
      } as any,
      githubOAuthClient: {
        repos: async (accessToken: string, signal?: AbortSignal) => {
          repoCalls += 1;
          return reposBehavior(accessToken, signal);
        },
      } as any,
    });

    const getServices = async () => {
      const res = await request(app).get('/api/services').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('ghu_secret_do_not_leak');
      return {
        body: res.body,
        github: res.body.services.find((s: any) => s.id === 'github'),
        slack: res.body.services.find((s: any) => s.id === 'slack'),
      };
    };

    // 1. Sequence: healthy -> 503 -> recovered healthy on same app (never keeps stale green/scope)
    tokenCalls = 0;
    repoCalls = 0;
    const initial = await getServices();
    expect(initial.github).toMatchObject({
      configured: true,
      connected: true,
      personalStatus: 'connected',
      connectionStatus: 'healthy',
      allowedScope: ['nhom/ati'],
    });
    expect(initial.slack?.configured).toBe(true);
    expect([tokenCalls, repoCalls]).toEqual([1, 1]);

    tokenCalls = 0;
    repoCalls = 0;
    reposBehavior = async () => {
      throw new GitHubOAuthError('server', 503);
    };
    const outage503 = await getServices();
    expect(outage503.github).toMatchObject({
      configured: true,
      connected: false,
      personalStatus: 'temporarily_unavailable',
      connectionStatus: 'unhealthy',
      allowedScope: [],
    });
    expect(outage503.github.connectedAt).toBe('2026-12-26T00:00:00.503Z');
    expect(outage503.github).not.toHaveProperty('error');
    expect(outage503.github).not.toHaveProperty('errorMessage');
    expect(outage503.github).not.toHaveProperty('statusReason');
    expect(outage503.github).not.toHaveProperty('details');
    expect(JSON.stringify(outage503.github)).not.toContain('GitHub OAuth request failed: server (503)');
    expect(JSON.stringify(outage503.github)).not.toContain('GitHubOAuthError');
    const { connectedAt: _outageConnectedAt, ...githubWithoutTimestamp } = outage503.github;
    expect(JSON.stringify(githubWithoutTimestamp)).not.toContain('503');
    expect(outage503.slack?.configured).toBe(true);
    expect([tokenCalls, repoCalls]).toEqual([1, 1]);

    tokenCalls = 0;
    repoCalls = 0;
    reposBehavior = async () => [{ id: '101', fullName: 'nhom/ati', member: true }];
    const recovered = await getServices();
    expect(recovered.github).toMatchObject({
      configured: true,
      connected: true,
      personalStatus: 'connected',
      connectionStatus: 'healthy',
      allowedScope: ['nhom/ati'],
    });
    expect([tokenCalls, repoCalls]).toEqual([1, 1]);

    // 2. HTTP 429 rate limit -> temporarily_unavailable, 0 retries
    tokenCalls = 0;
    repoCalls = 0;
    reposBehavior = async () => {
      throw new GitHubOAuthError('rejected', 429);
    };
    const rateLimited = await getServices();
    expect(rateLimited.github).toMatchObject({
      configured: true,
      connected: false,
      personalStatus: 'temporarily_unavailable',
      connectionStatus: 'unhealthy',
      allowedScope: [],
    });
    expect([tokenCalls, repoCalls]).toEqual([1, 1]);

    // 3. Malformed non-array response -> temporarily_unavailable
    tokenCalls = 0;
    repoCalls = 0;
    reposBehavior = async () => ({ unexpected: 'object' });
    const malformed = await getServices();
    expect(malformed.github).toMatchObject({
      configured: true,
      connected: false,
      personalStatus: 'temporarily_unavailable',
      connectionStatus: 'unhealthy',
      allowedScope: [],
    });
    expect([tokenCalls, repoCalls]).toEqual([1, 1]);

    // 4. Token manager network failure -> temporarily_unavailable, repos() NOT called
    tokenCalls = 0;
    repoCalls = 0;
    tokenBehavior = async () => {
      throw new StepError({ category: 'NETWORK', message: 'ECONNRESET upstream' });
    };
    const tokenNetErr = await getServices();
    expect(tokenNetErr.github).toMatchObject({
      configured: true,
      connected: false,
      personalStatus: 'temporarily_unavailable',
      connectionStatus: 'unhealthy',
      allowedScope: [],
    });
    expect([tokenCalls, repoCalls]).toEqual([1, 0]);

    // 5. Real AbortSignal timeout (shortened deadline) -> temporarily_unavailable, 0 retries
    tokenBehavior = async () => 'ghu_secret_do_not_leak';
    tokenCalls = 0;
    repoCalls = 0;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(40));
    try {
      reposBehavior = async (_tok, signal) =>
        new Promise((_resolve, reject) => {
          expect(signal).toBeInstanceOf(AbortSignal);
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      const timedOut = await getServices();
      expect(timedOut.github).toMatchObject({
        configured: true,
        connected: false,
        personalStatus: 'temporarily_unavailable',
        connectionStatus: 'unhealthy',
        allowedScope: [],
      });
      expect([tokenCalls, repoCalls]).toEqual([1, 1]);
    } finally {
      timeoutSpy.mockRestore();
    }

    // 6. Auth failure (invalid_grant / 401) -> reconnect_required (distinct from temporarily_unavailable)
    reposBehavior = async () => {
      throw new GitHubOAuthError('invalid_grant', 401);
    };
    const authLost = await getServices();
    expect(authLost.github).toMatchObject({
      configured: false,
      connected: false,
      personalStatus: 'reconnect_required',
      connectionStatus: 'unconfigured',
      allowedScope: [],
    });

    // 7. Empty array -> needs_membership (distinct from temporarily_unavailable)
    reposBehavior = async () => [];
    const emptyRepos = await getServices();
    expect(emptyRepos.github).toMatchObject({
      configured: false,
      connected: false,
      personalStatus: 'needs_membership',
      connectionStatus: 'needs_scope',
      allowedScope: [],
    });

    // Route must never mutate credentials
    expect(markReconnectRequired).not.toHaveBeenCalled();
  });

  it('keeps notion shared (without personalStatus) when notion.repo is passed without notion.oauth', async () => {
    const getActive = vi.fn().mockResolvedValue(null);
    const appWithoutOAuth = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
      } as any,
      encryptionKey: key,
      notion: {
        repo: { getActive } as any,
      },
    });

    const resWithoutOAuth = await request(appWithoutOAuth)
      .get('/api/services')
      .set('Authorization', `Bearer ${token}`);
    expect(resWithoutOAuth.status).toBe(200);
    const notionShared = resWithoutOAuth.body.services.find((s: any) => s.id === 'notion');
    expect(notionShared).toMatchObject({
      id: 'notion',
      connection: 'shared',
      connected: false,
      configured: false,
      connectionStatus: 'unconfigured',
    });
    expect(notionShared.personalStatus).toBeUndefined();
    expect(getActive).not.toHaveBeenCalled();

    const appWithOAuth = createApp({
      jwtSecret: secret,
      credentialRepo: {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
      } as any,
      encryptionKey: key,
      notion: {
        oauth: {
          clientId: 'notion-client-id',
          clientSecret: 'notion-client-secret',
          redirectUri: 'http://localhost:5174/api/connections/notion/callback',
          authorizationUrl: 'https://api.notion.com/v1/oauth/authorize',
          apiBaseUrl: 'https://api.notion.com',
        },
        repo: { getActive } as any,
      },
    });

    const resWithOAuth = await request(appWithOAuth)
      .get('/api/services')
      .set('Authorization', `Bearer ${token}`);
    expect(resWithOAuth.status).toBe(200);
    const notionPersonal = resWithOAuth.body.services.find((s: any) => s.id === 'notion');
    expect(notionPersonal).toMatchObject({
      id: 'notion',
      connection: 'personal',
      connected: false,
      personalStatus: 'not_connected',
    });
    expect(getActive).toHaveBeenCalledWith('user-a');
  });

  it('Finding 2: fails closed in plugin credential routes when personal mode lacks userId or organization mode lacks workspaceId', async () => {
    const legacySharedEnc = encryptCredentials(
      { apiKey: 'legacy-null-secret', allowedScope: { projects: ['proj-null'] } },
      key,
    );
    const getCredentials = vi.fn(async (_service: string, scopeId?: string | null) =>
      scopeId === null ? { id: 'cred-null', service: 'demo_plugin', config: legacySharedEnc } : null,
    );
    const getPersonalCredentials = vi.fn(async () => null);
    const upsertPersonalCredentials = vi.fn(async () => ({}));
    const upsertCredentials = vi.fn(async () => ({}));
    const saveCredentials = vi.fn(async () => ({}));
    const deletePersonalCredentials = vi.fn(async () => {});
    const deleteCredentials = vi.fn(async () => {});

    const pluginRegistry = new PluginRegistry();
    pluginRegistry.register({
      id: 'demo_plugin',
      kind: 'native',
      displayName: 'Demo Plugin',
      description: 'Plugin for credential guard tests',
      ui: { category: 'dev', iconKey: 'demo_plugin', connectMode: 'shared_credentials' },
      auth: {
        mode: 'api_key',
        credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password' }],
        scopeKey: 'projects',
        scopeLabel: 'Project',
      },
      resolveRuntime: async () => null,
    });

    let ctxState: { mode: 'personal' | 'organization' | 'legacy'; workspaceId?: string | null; role?: string; userId?: string } = {
      mode: 'personal',
      workspaceId: null,
      userId: undefined,
    };

    const testApp = express();
    testApp.use(express.json());
    testApp.use((req: any, _res, next) => {
      req.workspace = {
        mode: ctxState.mode,
        workspaceId: ctxState.workspaceId,
        ...(ctxState.role ? { role: ctxState.role } : {}),
      };
      if (ctxState.userId !== undefined) {
        req.user = { id: ctxState.userId, email: 'u@example.test' };
      }
      next();
    });
    testApp.use(
      '/api/services',
      createServicesRoutes({
        credentialRepo: {
          getCredentials,
          getPersonalCredentials,
          upsertPersonalCredentials,
          upsertCredentials,
          saveCredentials,
          deletePersonalCredentials,
          deleteCredentials,
        } as any,
        encryptionKey: key,
        pluginRegistry,
      }),
    );

    // 1. Personal mode without userId must NEVER leak null-scoped credentials and must return 401 on mutations/tests
    for (const missingUserId of [undefined, '', '   ']) {
      ctxState = { mode: 'personal', workspaceId: null, userId: missingUserId };

      const listRes = await request(testApp).get('/api/services');
      expect(listRes.status).toBe(200);
      const demo = listRes.body.services.find((s: any) => s.id === 'demo_plugin');
      expect(demo).toMatchObject({ configured: false, connected: false, allowedScope: [] });
      expect(JSON.stringify(listRes.body)).not.toContain('proj-null');

      const testRes = await request(testApp).post('/api/services/demo_plugin/test').send({});
      expect(testRes.status).toBe(401);

      const saveRes = await request(testApp)
        .post('/api/services/demo_plugin/credentials')
        .send({ credentials: { apiKey: 'secret-1' }, allowedScope: ['proj-1'] });
      expect(saveRes.status).toBe(401);

      const delRes = await request(testApp).delete('/api/services/demo_plugin');
      expect(delRes.status).toBe(401);
    }
    expect(getCredentials).not.toHaveBeenCalled();
    expect(getPersonalCredentials).not.toHaveBeenCalled();
    expect(upsertPersonalCredentials).not.toHaveBeenCalled();
    expect(saveCredentials).not.toHaveBeenCalled();
    expect(deletePersonalCredentials).not.toHaveBeenCalled();
    expect(deleteCredentials).not.toHaveBeenCalled();

    // 2. Organization mode without workspaceId must NEVER forward undefined workspaceId and must return 400 on mutations/tests
    for (const missingWsId of [undefined, null, '', '   ']) {
      ctxState = { mode: 'organization', workspaceId: missingWsId, role: 'admin', userId: 'admin-1' };

      const listRes = await request(testApp).get('/api/services');
      expect(listRes.status).toBe(200);
      const demo = listRes.body.services.find((s: any) => s.id === 'demo_plugin');
      expect(demo).toMatchObject({ configured: false, connected: false, allowedScope: [] });

      const testRes = await request(testApp).post('/api/services/demo_plugin/test').send({});
      expect(testRes.status).toBe(400);

      const saveRes = await request(testApp)
        .post('/api/services/demo_plugin/credentials')
        .send({ credentials: { apiKey: 'secret-1' }, allowedScope: ['proj-1'] });
      expect(saveRes.status).toBe(400);

      const delRes = await request(testApp).delete('/api/services/demo_plugin');
      expect(delRes.status).toBe(400);
    }
    expect(getCredentials).not.toHaveBeenCalled();
    expect(upsertCredentials).not.toHaveBeenCalled();
    expect(deleteCredentials).not.toHaveBeenCalled();
  });
});
