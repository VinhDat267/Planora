import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { validateDatabaseUrl, createSyntheticUser } from '../helpers/jira-test-db.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { PluginOAuthStateRepo } from '../../src/db/repositories/plugin-oauth-state-repo.js';
import { TrelloTeamRepo } from '../../src/db/repositories/trello-team-repo.js';
import { encryptCredentials } from '@wap/tool-adapters';

const MIGRATE_SCRIPT = fileURLToPath(new URL('../../../../db/v3/migrate.mjs', import.meta.url));
const MIGRATION_0045 = fileURLToPath(
  new URL('../../../../db/v3/0045_native_grant_epochs.sql', import.meta.url),
);
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function runMigrateSync(databaseUrl: string) {
  return spawnSync(process.execPath, [MIGRATE_SCRIPT], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8',
  });
}

describe.skipIf(!process.env.DATABASE_URL)(
  '0045_native_grant_epochs migration and epoch invariants',
  () => {
    let adminPool: pg.Pool;
    let dbName: string;
    let dbUrl: string;
    let db: pg.Pool;

    beforeAll(async () => {
      const rawUrl = validateDatabaseUrl(process.env.DATABASE_URL);
      dbName = `native_epoch_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
      const adminUrl = new URL(rawUrl);
      adminUrl.pathname = '/postgres';
      const targetUrl = new URL(rawUrl);
      targetUrl.pathname = `/${dbName}`;
      dbUrl = targetUrl.href;

      adminPool = new pg.Pool({ connectionString: adminUrl.href, max: 1 });
      adminPool.on('error', () => {});
      await adminPool.query(`CREATE DATABASE "${dbName}"`);

      const migrated = runMigrateSync(dbUrl);
      if (migrated.status !== 0) {
        throw new Error(`migrate.mjs failed: ${migrated.stderr}`);
      }

      db = new pg.Pool({ connectionString: dbUrl, max: 4 });
      db.on('error', () => {});
    });

    afterAll(async () => {
      if (db) await db.end().catch(() => {});
      if (adminPool) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
        await adminPool.end().catch(() => {});
      }
    });

    it('is idempotent when re-run twice, enforces non-negative version, and cascades on user delete', async () => {
      const sql = await readFile(resolve(MIGRATION_0045), 'utf8');
      await db.query(sql);
      await db.query(sql);

      const userId = await createSyntheticUser(db, 'Epoch User', 'epoch');
      const repo = new CredentialRepo(db, ENCRYPTION_KEY);

      // Existing user without epoch row starts at 0
      expect(await repo.getNativeGrantEpoch('github', userId)).toBe(0);

      // Reject negative version via CHECK constraint
      await expect(
        db.query(
          `INSERT INTO native_grant_epochs (service, user_id, version) VALUES ('github', $1, -1)`,
          [userId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Existing personal credential remains readable and compatible
      const cred = await repo.saveCredentials(
        'github',
        encryptCredentials({ accessToken: 'gho_legacy', login: 'legacy', githubUserId: '101' }, ENCRYPTION_KEY),
        userId,
      );
      expect(cred.id).toBeTruthy();
      const afterSave = await repo.getNativeGrantEpoch('github', userId);
      expect(afterSave).toBeGreaterThanOrEqual(1);

      // Disconnect keeps epoch row and increments version
      await repo.deletePersonalCredentials('github', userId);
      const afterDisconnect = await repo.getNativeGrantEpoch('github', userId);
      expect(afterDisconnect).toBe(afterSave + 1);

      // Deleting a shared org credential by workspace UUID must not violate native_grant_epochs FK
      const randomWorkspaceUuid = randomUUID();
      await expect(repo.deleteCredentials('slack', randomWorkspaceUuid)).resolves.toBeUndefined();
      const wsEpochRows = await db.query(
        'SELECT version FROM native_grant_epochs WHERE service = $1 AND user_id = $2',
        ['slack', randomWorkspaceUuid],
      );
      expect(wsEpochRows.rowCount).toBe(0);

      // Cascade deletes epoch row when user is deleted
      await db.query('DELETE FROM users WHERE id = $1', [userId]);
      const left = await db.query(
        'SELECT version FROM native_grant_epochs WHERE service = $1 AND user_id = $2',
        ['github', userId],
      );
      expect(left.rowCount).toBe(0);
    });

    it('serializes plugin_oauth_states pruning and epoch clearing without 40P01 deadlocks', async () => {
      const userId = await createSyntheticUser(db, 'Deadlock User', 'deadlock');
      const sessionId = (
        await db.query<{ id: string }>(
          `INSERT INTO auth_sessions (user_id, refresh_token_hash, expires_at)
           VALUES ($1, $2, now() + interval '1 day')
           RETURNING id`,
          [userId, randomBytes(32).toString('hex')],
        )
      ).rows[0]!.id;

      const repo = new CredentialRepo(db, ENCRYPTION_KEY);
      const stateRepo = new PluginOAuthStateRepo(db);
      const now = Date.now();

      // Seed expired + open rows to force overlapping index scans
      for (let i = 0; i < 6; i++) {
        const isExpired = i < 3;
        await db.query(
          `INSERT INTO plugin_oauth_states (
             state_hash, plugin_id, connector_id, workspace_mode, workspace_id,
             user_id, session_id, code_verifier, browser_binding_hash,
             issuer_verification_mode, expected_issuer, redirect_uri,
             auth_config_hash, auth_config_version, expected_grant_identity_version,
             expires_at, created_at
           )
           VALUES ($1, 'github', NULL, 'personal', NULL, $2, $3, 'v', $4,
                   'dedicated_redirect_uri', 'https://github.com', 'http://127.0.0.1/cb',
                   $5, 1, 0, $6, now() - interval '10 minutes')`,
          [
            randomBytes(32).toString('hex'),
            userId,
            sessionId,
            randomBytes(32).toString('hex'),
            randomBytes(32).toString('hex'),
            new Date(isExpired ? now - 60_000 : now + 600_000),
          ],
        );
      }

      const workers = Array.from({ length: 12 }, (_, idx) => {
        if (idx % 2 === 0) {
          return stateRepo.createState(
            {
              stateHash: randomBytes(32).toString('hex'),
              pluginId: 'github',
              connectorId: null,
              workspaceMode: 'personal',
              workspaceId: null,
              userId,
              sessionId,
              codeVerifier: 'verifier_12345678901234567890123456789012345',
              browserBindingHash: randomBytes(32).toString('hex'),
              issuerVerificationMode: 'dedicated_redirect_uri',
              expectedIssuer: 'https://github.com',
              redirectUri: 'http://127.0.0.1:5174/connections/native/github/0123456789abcdef/callback',
              authConfigHash: randomBytes(32).toString('hex'),
              authConfigVersion: 1,
              expectedGrantIdentityVersion: idx,
              returnTo: null,
              expiresAt: new Date(now + 600_000),
            },
            now,
          );
        }
        return repo.deletePersonalCredentials('github', userId);
      });

      const results = await Promise.allSettled(workers);
      const deadlocks = results.filter(
        (r) => r.status === 'rejected' && (r.reason as { code?: string })?.code === '40P01',
      );
      expect(deadlocks).toHaveLength(0);
      const unexpectedFailures = results.filter((r) => r.status === 'rejected');
      expect(unexpectedFailures).toHaveLength(0);
    });

    it('serializes concurrent first-create TrelloTeamRepo.replace calls without FK 23503 or merged boards', async () => {
      const userId = await createSyntheticUser(db, 'Trello First-Create', 'trfc');
      const teamRepo = new TrelloTeamRepo(db);

      // Case A: parallel first-create across two different Trello workspaces on fresh scopeIds
      for (let i = 0; i < 10; i++) {
        const scopeId = `personal:${randomUUID()}`;
        const [r1, r2] = await Promise.all([
          teamRepo.replace({
            scopeId,
            chosenBy: userId,
            workspaceId: 'ws-alpha',
            workspaceName: 'Alpha WS',
            boards: [
              { boardId: 'a1', boardName: 'Alpha 1' },
              { boardId: 'a2', boardName: 'Alpha 2' },
              { boardId: 'a3', boardName: 'Alpha 3' },
            ],
          }),
          teamRepo.replace({
            scopeId,
            chosenBy: userId,
            workspaceId: 'ws-beta',
            workspaceName: 'Beta WS',
            boards: [
              { boardId: 'b1', boardName: 'Beta 1' },
              { boardId: 'b2', boardName: 'Beta 2' },
              { boardId: 'b3', boardName: 'Beta 3' },
            ],
          }),
        ]);
        expect(r1.workspaceId).toBe('ws-alpha');
        expect(r2.workspaceId).toBe('ws-beta');
        const final = await teamRepo.get(scopeId);
        expect(final).not.toBeNull();
        expect(final!.boards).toHaveLength(3);
        const expectedPrefix = final!.workspaceId === 'ws-alpha' ? 'a' : 'b';
        expect(final!.boards.map((b) => b.boardId).sort()).toEqual([
          `${expectedPrefix}1`,
          `${expectedPrefix}2`,
          `${expectedPrefix}3`,
        ]);
      }

      // Case B: parallel first-create on same workspace with 6 + 6 distinct boards never merges to 12
      for (let i = 0; i < 10; i++) {
        const scopeId = `personal:${randomUUID()}`;
        const boardsA = Array.from({ length: 6 }, (_, k) => ({ boardId: `sa-${k}`, boardName: `SA ${k}` }));
        const boardsB = Array.from({ length: 6 }, (_, k) => ({ boardId: `sb-${k}`, boardName: `SB ${k}` }));
        await Promise.all([
          teamRepo.replace({
            scopeId,
            chosenBy: userId,
            workspaceId: 'ws-same',
            workspaceName: 'Same WS',
            boards: boardsA,
          }),
          teamRepo.replace({
            scopeId,
            chosenBy: userId,
            workspaceId: 'ws-same',
            workspaceName: 'Same WS',
            boards: boardsB,
          }),
        ]);
        const final = await teamRepo.get(scopeId);
        expect(final).not.toBeNull();
        expect(final!.boards).toHaveLength(6);
      }
    });

    it('F4: missing 0045 rejects GitHub/Trello epoch & credential mutations with 503 NATIVE_GRANT_SCHEMA_UNAVAILABLE and preserves existing grants on rollback', async () => {
      const userId = await createSyntheticUser(db, 'Missing Epoch User', 'noepoch');
      const sessionId = (
        await db.query<{ id: string }>(
          `INSERT INTO auth_sessions (user_id, refresh_token_hash, expires_at)
           VALUES ($1, $2, now() + interval '1 day')
           RETURNING id`,
          [userId, randomBytes(32).toString('hex')],
        )
      ).rows[0]!.id;
      const repo = new CredentialRepo(db, ENCRYPTION_KEY);

      // Seed an existing GitHub grant while 0045 exists, and leave Trello empty
      const existingGh = await repo.saveCredentials(
        'github',
        encryptCredentials({ accessToken: 'gho_keep', login: 'keep', githubUserId: '777' }, ENCRYPTION_KEY),
        userId,
      );
      expect(await repo.getPersonalConnectionStatus('trello', userId)).toBeNull();

      await db.query('ALTER TABLE native_grant_epochs RENAME TO native_grant_epochs_f4_hidden');
      try {
        for (const service of ['github', 'trello'] as const) {
          await expect(repo.getNativeGrantEpoch(service, userId)).rejects.toMatchObject({
            status: 503,
            code: 'NATIVE_GRANT_SCHEMA_UNAVAILABLE',
          });
          await expect(
            repo.saveNativeOAuthGrantAtomic({
              service,
              userId,
              sessionId,
              workspaceMode: 'personal',
              workspaceId: null,
              config: encryptCredentials({ accessToken: 'tok', refreshToken: 'rt' }, ENCRYPTION_KEY),
              expectedEpoch: 0,
            }),
          ).rejects.toMatchObject({
            status: 503,
            code: 'NATIVE_GRANT_SCHEMA_UNAVAILABLE',
          });
          await expect(
            repo.saveCredentials(
              service,
              encryptCredentials({ accessToken: 'tok_new' }, ENCRYPTION_KEY),
              userId,
            ),
          ).rejects.toMatchObject({
            status: 503,
            code: 'NATIVE_GRANT_SCHEMA_UNAVAILABLE',
          });
          await expect(
            repo.upsertPersonalCredentials({
              service,
              userId,
              config: encryptCredentials({ accessToken: 'tok_up' }, ENCRYPTION_KEY),
            }),
          ).rejects.toMatchObject({
            status: 503,
            code: 'NATIVE_GRANT_SCHEMA_UNAVAILABLE',
          });
          await expect(repo.deletePersonalCredentials(service, userId)).rejects.toMatchObject({
            status: 503,
            code: 'NATIVE_GRANT_SCHEMA_UNAVAILABLE',
          });
          await expect(repo.deleteCredentials(service, userId)).rejects.toMatchObject({
            status: 503,
            code: 'NATIVE_GRANT_SCHEMA_UNAVAILABLE',
          });
        }

        // Rollback preserved the pre-existing GitHub grant and never created a Trello grant
        const ghStillThere = await repo.getPersonalConnectionStatus('github', userId);
        expect(ghStillThere?.id).toBe(existingGh.id);
        expect(ghStillThere?.status).toBe('active');
        expect(await repo.getPersonalConnectionStatus('trello', userId)).toBeNull();

        // Non-pilot services remain compatible when 0045 is absent
        const notionSaved = await repo.saveCredentials(
          'notion',
          encryptCredentials({ accessToken: 'ntn_ok' }, ENCRYPTION_KEY),
          userId,
        );
        expect(notionSaved.id).toBeTruthy();
        await repo.deletePersonalCredentials('notion', userId);
      } finally {
        await db.query('ALTER TABLE native_grant_epochs_f4_hidden RENAME TO native_grant_epochs');
      }
    });
  },
);
