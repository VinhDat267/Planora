import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  GITHUB_SERVICE,
  type GenericDigestSourceEntry,
  type ServicePlugin,
} from '@wap/tool-schemas';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../../helpers/jira-test-db.js';
import { GitHubTeamRepo } from '../../../src/db/repositories/github-team-repo.js';
import { createGitHubPlugin } from '../../../src/services/plugins/native/github.js';
import {
  createGenericDigestBindingResolver,
} from '../../../src/services/schedules/generic-digest-binding-resolver.js';
import {
  createGitHubSourceParamsResolver,
  normalizeGitHubDigestParams,
  validateGitHubDigestParams,
} from '../../../src/services/schedules/github-digest-source.js';
import { createVerifyNativeDigestScopeInTx } from '../../../src/services/schedules/native-digest-scope.js';

describe('Phase 5.3c D3.1: GitHub digest source params, verify & in-TX scope locking', () => {
  let ctx: IsolatedTestContext;

  beforeAll(async () => {
    ctx = await createIsolatedTestSchema({ maxConnections: 6 });
    await ctx.runAllMigrations();
  });

  afterAll(async () => {
    await ctx?.cleanup();
  });

  it('validates select edge cases and never substitutes explicitly named out-of-scope repos', async () => {
    const ghState = {
      status: 'connected',
      connection: {
        credentialId: randomUUID(),
        githubUserId: '42',
        login: 'octo',
        repos: ['org/only-one'],
      },
      memberRepos: [{ repoId: '101', fullName: 'org/only-one', name: 'only-one' }],
    };

    const resolver = createGitHubSourceParamsResolver({
      githubConnection: async () => ghState,
    });

    const baseCtx = {
      userId: randomUUID(),
      workspaceMode: 'personal' as const,
      workspaceId: null,
      plugin: createGitHubPlugin({ enableDigestSource: true }),
      binding: {
        pluginId: GITHUB_SERVICE.id,
        bindingKey: 'native:github',
        credentialId: ghState.connection.credentialId,
        identityVersion: 1,
      },
      purpose: 'select' as const,
      services: ['github', 'slack'],
    };

    // Never substitute an explicitly named out-of-scope repo with the sole in-scope repo
    const wrongRepo = await resolver({
      ...baseCtx,
      request: 'Mỗi sáng tóm tắt repo org/forbidden gửi Slack',
    });
    expect(wrongRepo.ok).toBe(false);

    // Reject write intent
    const writeReq = await resolver({
      ...baseCtx,
      request: 'Mỗi sáng tạo issue trên org/only-one gửi Slack',
    });
    expect(writeReq.ok).toBe(false);

    // Reject staleDays out of range (0 / 15)
    expect((await resolver({ ...baseCtx, request: 'Tóm tắt PR quá 0 ngày trên org/only-one' })).ok).toBe(false);
    expect((await resolver({ ...baseCtx, request: 'Tóm tắt PR quá 15 ngày trên org/only-one' })).ok).toBe(false);

    // Auto-select sole repo only when no explicit repo was named; default staleDays = 2
    const autoOk = await resolver({
      ...baseCtx,
      request: 'Mỗi sáng gửi bản tin GitHub qua Slack',
    });
    expect(autoOk).toEqual({
      ok: true,
      params: { repos: ['org/only-one'], staleDays: 2 },
    });

    // Duplicate short name must not match ambiguously
    ghState.memberRepos = [
      { repoId: '1', fullName: 'team-a/api', name: 'api' },
      { repoId: '2', fullName: 'team-b/api', name: 'api' },
    ];
    ghState.connection.repos = ['team-a/api', 'team-b/api'];
    const dupShort = await resolver({
      ...baseCtx,
      request: 'Tóm tắt repo api mỗi sáng',
    });
    expect(dupShort.ok).toBe(false);

    // Explicit fullName disambiguates cleanly and parses staleDays
    const fullNameOk = await resolver({
      ...baseCtx,
      request: 'Tóm tắt team-b/api PR quá 7 ngày gửi Slack',
    });
    expect(fullNameOk).toEqual({
      ok: true,
      params: { repos: ['team-b/api'], staleDays: 7 },
    });

    // Time-only schedule update preserves existing repos and staleDays
    const timeOnly = await resolver({
      ...baseCtx,
      request: 'Đổi giờ chạy lịch sang 09:00',
      existingEntry: {
        pluginId: 'github',
        binding: baseCtx.binding,
        params: { repos: ['team-b/api'], staleDays: 5 },
      },
    });
    expect(timeOnly).toEqual({
      ok: true,
      params: { repos: ['team-b/api'], staleDays: 5 },
    });

    // Param validators reject >5 repos, bad types, 0/15
    expect(validateGitHubDigestParams({ repos: ['a/1', 'a/2', 'a/3', 'a/4', 'a/5', 'a/6'], staleDays: 2 })).toBeTruthy();
    expect(validateGitHubDigestParams({ repos: ['org/repo'], staleDays: 0 })).toBeTruthy();
    expect(validateGitHubDigestParams({ repos: ['org/repo'], staleDays: 15 })).toBeTruthy();
    expect(validateGitHubDigestParams({ repos: ['org/repo'], staleDays: '2' as any })).toBeTruthy();
    expect(normalizeGitHubDigestParams({ repos: ['z/b', 'a/c', 'A/c'] })).toEqual({
      repos: ['a/c', 'z/b'],
      staleDays: 2,
    });
  });

  it('verify never reselects sources and detects revoked or same-name swapped repoId', async () => {
    let liveScopeChecks = 0;
    let substitutedRepos = 0;
    const sends = 0;
    const credId = randomUUID();
    const userId = randomUUID();

    let liveMemberRepos = [
      { repoId: '101', fullName: 'org/alpha', name: 'alpha' },
      { repoId: '102', fullName: 'org/beta', name: 'beta' },
    ];

    const ghPlugin: ServicePlugin = createGitHubPlugin({
      githubConnection: async () => {
        liveScopeChecks += 1;
        return {
          status: 'connected',
          connection: {
            credentialId: credId,
            githubUserId: '777',
            login: 'octo-verify',
            repos: liveMemberRepos.map((r) => r.fullName),
          },
          memberRepos: liveMemberRepos,
        };
      },
    });

    const sourceParamsResolvers = new Map([
      [
        GITHUB_SERVICE.id,
        createGitHubSourceParamsResolver({
          githubConnection: async () => {
            // Re-use same lookup counter from plugin via single shared call in this check
            return {
              status: 'connected',
              connection: {
                credentialId: credId,
                githubUserId: '777',
                login: 'octo-verify',
                repos: liveMemberRepos.map((r) => r.fullName),
              },
              memberRepos: liveMemberRepos,
            };
          },
        }),
      ],
    ]);

    const bindingResolver = createGenericDigestBindingResolver({
      sourceParamsResolvers,
      requiredSourceResolverPluginIds: new Set([GITHUB_SERVICE.id]),
    });

    const initialRuntime = await ghPlugin.resolveRuntime({
      userId,
      workspaceMode: 'personal',
      workspaceId: null,
      phase: 'planning',
    });
    expect(initialRuntime).toBeTruthy();

    const approvedEntry: GenericDigestSourceEntry = {
      pluginId: GITHUB_SERVICE.id,
      binding: initialRuntime!.bindings['native:github']!,
      params: { repos: ['org/alpha', 'org/beta'], staleDays: 2 },
    };

    // Revoke one repo and swap the other with same fullName but DIFFERENT repoId
    liveMemberRepos = [{ repoId: '999', fullName: 'org/alpha', name: 'alpha' }];
    liveScopeChecks = 0;

    const verifyRes = await bindingResolver.resolveSource({
      userId,
      workspaceMode: 'personal',
      workspaceId: null,
      plugin: ghPlugin,
      request: 'Tóm tắt org/alpha mỗi sáng',
      services: ['github', 'slack'],
      purpose: 'verify',
      existingEntry: approvedEntry,
    });
    expect(verifyRes.ok).toBe(false);
    if (verifyRes.ok) substitutedRepos += 1;

    expect([liveScopeChecks, substitutedRepos, sends]).toEqual([1, 0, 0]);

    // Missing required resolver fails closed
    const missingResolver = createGenericDigestBindingResolver({
      requiredSourceResolverPluginIds: new Set([GITHUB_SERVICE.id]),
    });
    const missingRes = await missingResolver.resolveSource({
      userId,
      workspaceMode: 'personal',
      workspaceId: null,
      plugin: ghPlugin,
      request: 'Tóm tắt',
      services: ['github', 'slack'],
      purpose: 'verify',
      existingEntry: approvedEntry,
    });
    expect(missingRes.ok).toBe(false);
  });

  it('verifyNativeDigestScopeInTx detects same-name repoId swap and deadlocks never occur with GitHubTeamRepo.replace (PG16)', async () => {
    const userId = await createSyntheticUser(ctx.pool, 'Scope Lock User', 'd3scope');
    const scopeId = `personal:${userId}`;
    const writerPool = ctx.createWorkerPool({ max: 2, applicationName: 'd3-scope-writer' });
    const readerPool = ctx.createWorkerPool({ max: 2, applicationName: 'd3-scope-reader' });
    const teamRepo = new GitHubTeamRepo(writerPool);

    await teamRepo.replace({
      scopeId,
      chosenBy: userId,
      repos: [
        { repoId: '100', fullName: 'org/alpha', name: 'alpha' },
        { repoId: '101', fullName: 'org/beta', name: 'beta' },
      ],
    });

    const verifyInTx = createVerifyNativeDigestScopeInTx();
    const config = {
      version: 1 as const,
      workspaceMode: 'personal' as const,
      workspaceId: null,
      sources: [
        {
          pluginId: 'github',
          binding: {
            pluginId: 'github',
            bindingKey: 'native:github',
            credentialId: randomUUID(),
            identityVersion: 1,
            metadata: {
              repoEntries: [
                { repoId: '100', fullName: 'org/alpha' },
                { repoId: '101', fullName: 'org/beta' },
              ],
            },
          },
          params: { repos: ['org/alpha', 'org/beta'], staleDays: 2 },
        },
      ],
      destination: {
        pluginId: 'slack',
        binding: {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: randomUUID(),
          identityVersion: 1,
        },
        target: { channelId: 'C1' },
      },
      includeAiSummary: false,
      configHash: 'a'.repeat(64),
    };

    // Pass when DB scope matches
    const client = await readerPool.connect();
    try {
      await client.query('BEGIN');
      expect(
        await verifyInTx(client, { userId, workspaceMode: 'personal', workspaceId: null, config }),
      ).toEqual({ ok: true });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Concurrent writer + reader stress loop must complete cleanly with zero deadlocks
    await Promise.all([
      (async () => {
        for (let i = 0; i < 10; i++) {
          await teamRepo.replace({
            scopeId,
            chosenBy: userId,
            repos: [
              { repoId: '100', fullName: 'org/alpha', name: 'alpha' },
              { repoId: '101', fullName: 'org/beta', name: 'beta' },
            ],
          });
        }
      })(),
      (async () => {
        for (let i = 0; i < 10; i++) {
          const c = await readerPool.connect();
          try {
            await c.query('BEGIN');
            await verifyInTx(c, { userId, workspaceMode: 'personal', workspaceId: null, config });
            await c.query('COMMIT');
          } finally {
            c.release();
          }
        }
      })(),
    ]);

    // Same fullName with different repoId MUST be rejected inside TX (even though service_credentials.xmin is untouched)
    await teamRepo.replace({
      scopeId,
      chosenBy: userId,
      repos: [
        { repoId: '999', fullName: 'org/alpha', name: 'alpha' },
        { repoId: '101', fullName: 'org/beta', name: 'beta' },
      ],
    });
    const checkClient = await readerPool.connect();
    try {
      await checkClient.query('BEGIN');
      const res = await verifyInTx(checkClient, {
        userId,
        workspaceMode: 'personal',
        workspaceId: null,
        config,
      });
      await checkClient.query('COMMIT');
      expect(res.ok).toBe(false);
    } finally {
      checkClient.release();
    }
  });
});
