import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GenericDigestConfigV1 } from '@wap/tool-schemas';
import { TrelloTeamRepo } from '../../../src/db/repositories/trello-team-repo.js';
import { createVerifyNativeDigestScopeInTx } from '../../../src/services/schedules/native-digest-scope.js';
import { createMigratedSchema } from '../../helpers/gmail-test-db.js';

describe('verifyNativeDigestScopeInTx (fail-closed & lock order)', () => {
  let db: Awaited<ReturnType<typeof createMigratedSchema>>;
  let pool: pg.Pool;
  let userId: string;
  let scopeId: string;
  let teamRepo: TrelloTeamRepo;
  const verify = createVerifyNativeDigestScopeInTx();

  beforeAll(async () => {
    db = await createMigratedSchema('native_digest_scope');
    pool = db.pool;
    userId = (await db.person()).id;
    scopeId = `personal:${userId}`;
    teamRepo = new TrelloTeamRepo(pool);

    await pool.query(
      'INSERT INTO github_team_scope (id, chosen_by, updated_at) VALUES ($1, $2, now())',
      [scopeId, userId],
    );
    await pool.query(
      'INSERT INTO github_team_repos (scope_id, repo_id, full_name, name) VALUES ($1, $2, $3, $4)',
      [scopeId, '101', 'acme/ati', 'ati'],
    );
    await teamRepo.replace({
      scopeId,
      chosenBy: userId,
      workspaceId: 'tw-alpha',
      workspaceName: 'Alpha WS',
      boards: [{ boardId: 'b1', boardName: 'Sprint Board' }],
    });
  });

  afterAll(async () => {
    await db?.close();
  });

  function makeGitHubConfig(metadata: Record<string, unknown>): GenericDigestConfigV1 {
    return {
      version: 1,
      workspaceMode: 'personal',
      workspaceId: null,
      configHash: '0'.repeat(64),
      includeAiSummary: false,
      sources: [
        {
          pluginId: 'github',
          binding: {
            pluginId: 'github',
            bindingKey: 'native:github',
            credentialId: randomUUID(),
            identityVersion: 1,
            metadata,
          },
          params: { repos: ['acme/ati'], staleDays: 7 },
        },
      ],
      destination: {
        pluginId: 'telegram',
        binding: {
          pluginId: 'telegram',
          bindingKey: 'native:telegram',
          credentialId: randomUUID(),
          identityVersion: 1,
          metadata: {},
        },
        target: { chatId: '123456' },
      },
    };
  }

  function makeTrelloConfig(metadata: Record<string, unknown>): GenericDigestConfigV1 {
    return {
      version: 1,
      workspaceMode: 'personal',
      workspaceId: null,
      configHash: '0'.repeat(64),
      includeAiSummary: false,
      sources: [
        {
          pluginId: 'trello',
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: randomUUID(),
            identityVersion: 1,
            metadata,
          },
          params: { boardIds: ['b1'], dueSoonHours: 24 },
        },
      ],
      destination: {
        pluginId: 'telegram',
        binding: {
          pluginId: 'telegram',
          bindingKey: 'native:telegram',
          credentialId: randomUUID(),
          identityVersion: 1,
          metadata: {},
        },
        target: { chatId: '123456' },
      },
    };
  }

  async function runVerify(config: GenericDigestConfigV1) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await verify(client, {
        userId,
        workspaceMode: 'personal',
        workspaceId: null,
        config,
      });
      await client.query('COMMIT');
      return result;
    } finally {
      client.release();
    }
  }

  it('fails closed when GitHub binding.metadata.repoEntries is missing or omits repoId for a pinned repo', async () => {
    const missingEntries = await runVerify(makeGitHubConfig({ repos: ['acme/ati'] }));
    expect(missingEntries.ok).toBe(false);
    if (!missingEntries.ok) {
      expect(missingEntries.code).toBe('REAUTHORIZATION_REQUIRED');
    }

    const emptyRepoId = await runVerify(
      makeGitHubConfig({
        repoEntries: [{ repoId: '', fullName: 'acme/ati' }],
      }),
    );
    expect(emptyRepoId.ok).toBe(false);
    if (!emptyRepoId.ok) {
      expect(emptyRepoId.code).toBe('REAUTHORIZATION_REQUIRED');
    }

    const valid = await runVerify(
      makeGitHubConfig({
        repoEntries: [{ repoId: '101', fullName: 'acme/ati' }],
      }),
    );
    expect(valid).toEqual({ ok: true });
  });

  it('fails closed when Trello binding.metadata.trelloWorkspaceId is missing or blank', async () => {
    const missingWs = await runVerify(makeTrelloConfig({ boardIds: ['b1'] }));
    expect(missingWs.ok).toBe(false);
    if (!missingWs.ok) {
      expect(missingWs.code).toBe('REAUTHORIZATION_REQUIRED');
    }

    const blankWs = await runVerify(makeTrelloConfig({ trelloWorkspaceId: '   ' }));
    expect(blankWs.ok).toBe(false);
    if (!blankWs.ok) {
      expect(blankWs.code).toBe('REAUTHORIZATION_REQUIRED');
    }

    const valid = await runVerify(makeTrelloConfig({ trelloWorkspaceId: 'tw-alpha' }));
    expect(valid).toEqual({ ok: true });
  });

  it('handles concurrent TrelloTeamRepo.replace workspace switches with verifyNativeDigestScopeInTx without FK 23503 or deadlock 40P01', async () => {
    const tasks: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      const wsId = i % 2 === 0 ? 'tw-beta' : 'tw-alpha';
      tasks.push(
        teamRepo.replace({
          scopeId,
          chosenBy: userId,
          workspaceId: wsId,
          workspaceName: `WS ${wsId}`,
          boards: [{ boardId: 'b1', boardName: 'Sprint Board' }],
        }),
      );
      tasks.push(runVerify(makeTrelloConfig({ trelloWorkspaceId: 'tw-alpha' })));
    }
    await expect(Promise.all(tasks)).resolves.toBeDefined();
  });
});
