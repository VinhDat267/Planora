import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { validateDatabaseUrl, createSyntheticUser } from '../helpers/jira-test-db.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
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
  },
);
