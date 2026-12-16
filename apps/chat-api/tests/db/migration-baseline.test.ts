import { describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';

const REPO_NODE_MODULES = fileURLToPath(new URL('../../../../node_modules', import.meta.url));
const MIGRATE_DIR = fileURLToPath(new URL('../../../../db/v3', import.meta.url));
const LIVE_MIGRATE_SCRIPT = fileURLToPath(new URL('../../../../db/v3/migrate.mjs', import.meta.url));
const LEDGER_MODULE_URL = new URL('../../../../db/v3/migration-ledger.mjs', import.meta.url).href;

type LedgerModule = typeof import('../../../../db/v3/migration-ledger.mjs');

async function loadLedgerModule(): Promise<LedgerModule> {
  return (await import(/* @vite-ignore */ LEDGER_MODULE_URL)) as LedgerModule;
}

const EXPECTED_LANDMARK_TABLES = [
  'users',
  'auth_sessions',
  'oauth_states',
  'schedules',
  'slack_connections',
  'trello_team_scope',
  'workspaces',
  'github_team_scope',
  'ati_workspaces',
  'notion_connections',
  'telegram_update_inbox',
  'jira_authorization_leases',
  'slack_write_outbox',
  'slack_assistant_artifacts',
  'sheets_digest_v2_migration_audit',
  'github_team_scope_legacy_archive',
  'sheets_append_leases',
  'telegram_chat_messages',
  'calendar_event_triggers',
  'calendar_trigger_watch_channels',
  'telegram_team_scope',
  'telegram_team_chats',
] as const;

const DUPLICATE_PREFIX_FILES = [
  '0014_slack_oauth_connections.sql',
  '0014_trello_oauth.sql',
  '0015_slack_callback_order.sql',
  '0015_workspaces.sql',
  '0016_sheets_automation_and_digest.sql',
  '0016_slack_processing_consents.sql',
  '0017_calendar_automation_digest.sql',
  '0017_slack_source_store.sql',
  '0018_github_oauth_and_digest.sql',
  '0018_slack_derived_lineage_and_purge.sql',
  '0019_jira_workspaces.sql',
  '0019_slack_signed_event_ingress.sql',
  '0019_telegram_oauth_and_digest.sql',
  '0020_notion_oauth_and_digest.sql',
  '0020_slack_lifecycle_validation_leases.sql',
  '0020_telegram_update_inbox.sql',
  '0021_calendar_digest_delivery.sql',
  '0021_jira_oauth_token.sql',
  '0021_slack_message_lineage_manifest.sql',
  '0022_jira_authorization_leases.sql',
  '0022_slack_plan_execution_lineage.sql',
] as const;

async function getBaselineSqlFiles(): Promise<string[]> {
  const allFiles = (await readdir(MIGRATE_DIR))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort();
  return allFiles.filter((name) => Number(name.slice(0, 4)) <= 41);
}

async function getAllLiveSqlFiles(): Promise<string[]> {
  return (await readdir(MIGRATE_DIR))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort();
}

async function createStagedBaselineDir(options?: { omitBaselineJson?: boolean }): Promise<{
  stageDir: string;
  baselineFiles: string[];
}> {
  const baselineFiles = await getBaselineSqlFiles();
  expect(baselineFiles).toHaveLength(53);

  const stageDir = await mkdtemp(join(tmpdir(), 'wap-mig-base-'));
  for (const file of baselineFiles) {
    await copyFile(join(MIGRATE_DIR, file), join(stageDir, file));
  }
  await copyFile(join(MIGRATE_DIR, 'migrate.mjs'), join(stageDir, 'migrate.mjs'));

  const ledgerSrc = join(MIGRATE_DIR, 'migration-ledger.mjs');
  if (existsSync(ledgerSrc)) {
    await copyFile(ledgerSrc, join(stageDir, 'migration-ledger.mjs'));
  }
  const baselineJsonSrc = join(MIGRATE_DIR, 'baseline-0041.json');
  if (!options?.omitBaselineJson && existsSync(baselineJsonSrc)) {
    await copyFile(baselineJsonSrc, join(stageDir, 'baseline-0041.json'));
  }

  await symlink(REPO_NODE_MODULES, join(stageDir, 'node_modules'), 'junction');
  return { stageDir, baselineFiles };
}

function runMigrateSync(scriptPath: string, databaseUrl: string) {
  return spawnSync(process.execPath, [scriptPath], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8',
  });
}

function runMigrateAsync(scriptPath: string, databaseUrl: string): Promise<{
  status: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function applySqlRangeDirectly(pool: pg.Pool, files: string[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const file of files) {
      const raw = await readFile(join(MIGRATE_DIR, file), 'utf8');
      const sql = raw.replace(/^\s*(?:BEGIN|COMMIT)\s*;\s*$/gim, '');
      await client.query(sql);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function withEphemeralDb<T>(prefix: string, fn: (ctx: { dbUrl: string; db: pg.Pool }) => Promise<T>): Promise<T> {
  const rawUrl = process.env.DATABASE_URL!;
  const dbName = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const adminUrl = new URL(rawUrl);
  adminUrl.pathname = '/postgres';
  const targetUrl = new URL(rawUrl);
  targetUrl.pathname = `/${dbName}`;

  const admin = new pg.Pool({ connectionString: adminUrl.href, max: 1 });
  admin.on('error', () => {});
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const db = new pg.Pool({ connectionString: targetUrl.href, max: 4 });
    db.on('error', () => {});
    try {
      return await fn({ dbUrl: targetUrl.href, db });
    } finally {
      await db.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

describe('migration-ledger pure helpers & baseline manifest', () => {
  it('normalizes CRLF/CR to LF when hashing SQL and changes hash on 1-byte edits', async () => {
    const ledger = await loadLedgerModule();
    const lfSql = 'CREATE TABLE example (\n  id INT PRIMARY KEY\n);\n';
    const crlfSql = lfSql.replace(/\n/g, '\r\n');
    const crSql = lfSql.replace(/\n/g, '\r');

    expect(ledger.normalizeSqlForHash(crlfSql)).toBe(lfSql);
    expect(ledger.normalizeSqlForHash(crSql)).toBe(lfSql);

    const expectedSha = createHash('sha256').update(lfSql, 'utf8').digest('hex');
    expect(ledger.computeMigrationSha256(lfSql)).toBe(expectedSha);
    expect(ledger.computeMigrationSha256(crlfSql)).toBe(expectedSha);
    expect(ledger.computeMigrationSha256(crSql)).toBe(expectedSha);

    const editedSql = 'CREATE TABLE example (\n  id BIGINT PRIMARY KEY\n);\n';
    expect(ledger.computeMigrationSha256(editedSql)).not.toBe(expectedSha);
  });

  it('normalizes PostgreSQL constraint definitions consistently', async () => {
    const ledger = await loadLedgerModule();
    expect(ledger.normalizeConstraintDef("  CHECK ( (id =   'default'::text) )\r\n")).toBe(
      "CHECK ( (id = 'default'::text) )",
    );
  });

  it('loads baseline-0041.json matching the 53 baseline files on disk and falls back when staged dir omits it', async () => {
    const ledger = await loadLedgerModule();
    const { stageDir, baselineFiles } = await createStagedBaselineDir({ omitBaselineJson: true });
    try {
      const manifest = await ledger.loadBaselineManifest(stageDir);
      expect(manifest.files).toHaveLength(53);
      expect(manifest.files.map((entry) => entry.filename)).toEqual(baselineFiles);

      for (const entry of manifest.files) {
        const diskRaw = await readFile(join(MIGRATE_DIR, entry.filename), 'utf8');
        expect(entry.sha256).toBe(ledger.computeMigrationSha256(diskRaw));
      }

      for (const table of EXPECTED_LANDMARK_TABLES) {
        expect(manifest.landmarkTables).toContain(table);
      }
      expect(manifest.landmarkTables).toContain('service_credentials');
      expect(manifest.landmarkTables.length).toBe(75);
      expect(Object.keys(manifest.tableColumns ?? {})).toHaveLength(75);
      const totalColumns = Object.values(manifest.tableColumns ?? {}).reduce((sum, cols) => sum + cols.length, 0);
      expect(totalColumns).toBe(790);
      expect(manifest.landmarkIndexes?.length).toBe(109);
      expect(Array.isArray(manifest.landmarkIndexes)).toBe(true);
      const indexes = Array.isArray(manifest.landmarkIndexes) ? manifest.landmarkIndexes : [];
      const uniqueIndexes = indexes.filter((entry) => entry.unique === true);
      expect(uniqueIndexes).toHaveLength(52);
      for (const entry of uniqueIndexes) {
        expect(typeof entry.nullsNotDistinct).toBe('boolean');
        expect(typeof entry.accessMethod).toBe('string');
        expect(Array.isArray(entry.keyExpressions) && entry.keyExpressions.length > 0).toBe(true);
        expect(entry.predicate === null || typeof entry.predicate === 'string').toBe(true);
      }

      expect(
        indexes.find(
          (entry) =>
            entry.table === 'service_credentials' &&
            entry.index === 'ux_service_credentials_service_owner',
        ),
      ).toEqual({
        table: 'service_credentials',
        index: 'ux_service_credentials_service_owner',
        unique: true,
        nullsNotDistinct: true,
        accessMethod: 'btree',
        keyExpressions: ['service', 'user_id', 'workspace_id'],
        predicate: null,
      });

      expect(
        indexes.find(
          (entry) =>
            entry.table === 'plans' &&
            entry.index === 'ux_plans_one_pending_per_conversation',
        ),
      ).toEqual({
        table: 'plans',
        index: 'ux_plans_one_pending_per_conversation',
        unique: true,
        nullsNotDistinct: false,
        accessMethod: 'btree',
        keyExpressions: ['conv_id'],
        predicate: "(status = 'pending'::text)",
      });

      expect(
        indexes.find(
          (entry) =>
            entry.table === 'slack_connections' &&
            entry.index === 'slack_identity_owner',
        ),
      ).toEqual({
        table: 'slack_connections',
        index: 'slack_identity_owner',
        unique: true,
        nullsNotDistinct: false,
        accessMethod: 'btree',
        keyExpressions: ['app_id', 'workspace_id', 'actor_id'],
        predicate: "(status <> 'disconnected'::text)",
      });

      expect(manifest.landmarkTriggers?.length).toBe(13);
      expect(manifest.landmarkFunctions?.length).toBe(15);
      expect((manifest.requiredConstraints ?? []).length).toBeGreaterThanOrEqual(15);

      const checkKeys = manifest.validatedConstraints.map((c) => `${c.schema}.${c.table}.${c.constraint}`);
      expect(checkKeys).toContain('public.telegram_team_scope.telegram_team_scope_id_check');
      expect(checkKeys).toContain('public.telegram_team_chats.telegram_team_chats_scope_id_check');
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe.skipIf(!process.env.DATABASE_URL)('R2-01: migration baseline verification & schema_migrations ledger (PG16)', () => {
  it('rejects legacy DBs stopped at 0038, 0039, 0040, or with one 0041 CHECK wrong, and bootstraps 53 rows on valid 0041', async () => {
    const { stageDir, baselineFiles } = await createStagedBaselineDir();
    try {
      const rejected: string[] = [];

      for (const stopPrefix of [38, 39, 40] as const) {
        await withEphemeralDb(`mig_stop_${stopPrefix}`, async ({ dbUrl, db }) => {
          const subset = baselineFiles.filter((f) => Number(f.slice(0, 4)) <= stopPrefix);
          await applySqlRangeDirectly(db, subset);

          const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(res.status).not.toBe(0);
          expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');

          const ledgerCheck = await db.query<{ tbl: string | null }>(
            `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
          );
          expect(ledgerCheck.rows[0]?.tbl).toBeNull();
          rejected.push(`00${stopPrefix}`);
        });
      }

      // Tamper with ONLY ONE of the two 0041 CHECK constraints (telegram_team_chats_scope_id_check reverted to 0019)
      await withEphemeralDb('mig_one_chk_chats', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(`
          ALTER TABLE telegram_team_chats DROP CONSTRAINT telegram_team_chats_scope_id_check;
          ALTER TABLE telegram_team_chats ADD CONSTRAINT telegram_team_chats_scope_id_check CHECK (scope_id = 'default');
        `);

        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(res.stderr).toContain('telegram_team_chats_scope_id_check');

        const ledgerCheck = await db.query<{ tbl: string | null }>(
          `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
        );
        expect(ledgerCheck.rows[0]?.tbl).toBeNull();
        rejected.push('one-check-wrong');
      });

      expect(rejected).toEqual(['0038', '0039', '0040', 'one-check-wrong']);

      // Also verify tampering ONLY telegram_team_scope_id_check or making it NOT VALID fails closed
      await withEphemeralDb('mig_one_chk_scope', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(`
          ALTER TABLE telegram_team_scope DROP CONSTRAINT telegram_team_scope_id_check;
          ALTER TABLE telegram_team_scope ADD CONSTRAINT telegram_team_scope_id_check CHECK (id = 'default');
        `);

        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(res.stderr).toContain('telegram_team_scope_id_check');

        const ledgerCheck = await db.query<{ tbl: string | null }>(
          `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
        );
        expect(ledgerCheck.rows[0]?.tbl).toBeNull();
      });

      await withEphemeralDb('mig_not_valid_chk', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(`
          ALTER TABLE telegram_team_scope DROP CONSTRAINT telegram_team_scope_id_check;
          ALTER TABLE telegram_team_scope ADD CONSTRAINT telegram_team_scope_id_check CHECK (
            id = 'default'
            OR id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR id ~* '^personal:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          ) NOT VALID;
        `);

        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(res.stderr).toContain('telegram_team_scope_id_check');

        const ledgerCheck = await db.query<{ tbl: string | null }>(
          `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
        );
        expect(ledgerCheck.rows[0]?.tbl).toBeNull();
      });

      // Valid 0041 DB without schema_migrations bootstraps exactly 53 baseline rows and no-ops on rerun
      await withEphemeralDb('mig_valid_0041', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);

        const pass1 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(pass1.status, pass1.stderr).toBe(0);
        expect(pass1.stdout.trim()).toBe('');

        const countRes = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`);
        const ledgerRows = countRes.rows[0]!.n;
        expect(ledgerRows).toBe(53);

        const rows = (
          await db.query<{ filename: string }>(`SELECT filename FROM schema_migrations ORDER BY filename`)
        ).rows.map((r) => r.filename);
        expect(rows).toEqual(baselineFiles);

        const pass2 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(pass2.status, pass2.stderr).toBe(0);
        expect(pass2.stdout.trim()).toBe('');
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 120_000);

  it('rejects a non-empty DB missing users, missing schedules_kind_check slack_digest, or missing landmark tables', async () => {
    const ledger = await loadLedgerModule();
    const { stageDir, baselineFiles } = await createStagedBaselineDir();
    try {
      // Non-empty DB with only a non-users table MUST NOT be treated as fresh
      await withEphemeralDb('mig_nonempty_nousers', async ({ dbUrl, db }) => {
        await db.query(`CREATE TABLE unrelated_app_state (id INT PRIMARY KEY)`);
        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');

        const check = await db.query<{ users_tbl: string | null; ledger_tbl: string | null }>(
          `SELECT to_regclass('public.users')::text AS users_tbl,
                  to_regclass('public.schema_migrations')::text AS ledger_tbl`,
        );
        expect(check.rows[0]).toEqual({ users_tbl: null, ledger_tbl: null });
      });

      // Missing slack_digest in schedules_kind_check fails verifyBaseline directly
      await withEphemeralDb('mig_bad_sched_chk', async ({ db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(`
          ALTER TABLE schedules DROP CONSTRAINT schedules_kind_check;
          ALTER TABLE schedules ADD CONSTRAINT schedules_kind_check CHECK (kind IN ('plan', 'sheets_digest'));
        `);
        const client = await db.connect();
        try {
          await expect(ledger.verifyBaseline(client)).rejects.toMatchObject({
            code: 'MIGRATION_BASELINE_INCOMPLETE',
          });
        } finally {
          client.release();
        }
      });

      // Missing landmark table sheets_append_leases fails verifyBaseline directly
      await withEphemeralDb('mig_missing_tbl', async ({ db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(`DROP TABLE sheets_append_leases`);
        const client = await db.connect();
        try {
          await expect(ledger.verifyBaseline(client)).rejects.toMatchObject({
            code: 'MIGRATION_BASELINE_INCOMPLETE',
          });
        } finally {
          client.release();
        }
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 45_000);

  it('applies all 53 baseline files on a fresh staged DB (and all live files on live db/v3), tracking duplicate prefixes and no-oping on rerun', async () => {
    const { stageDir, baselineFiles } = await createStagedBaselineDir();
    try {
      await withEphemeralDb('mig_fresh_53', async ({ dbUrl, db }) => {
        const pass1 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(pass1.status, pass1.stderr).toBe(0);
        expect(pass1.stdout.trim().split(/\r?\n/)).toEqual(baselineFiles.map((f) => `Applied ${f}`));

        const tracked = (
          await db.query<{ filename: string; sha256: string }>(
            `SELECT filename, sha256 FROM schema_migrations ORDER BY filename`,
          )
        ).rows;
        expect(tracked).toHaveLength(53);
        expect(tracked.map((r) => r.filename)).toEqual(baselineFiles);

        for (const dupFile of DUPLICATE_PREFIX_FILES) {
          expect(tracked.some((r) => r.filename === dupFile)).toBe(true);
        }

        const pass2 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(pass2.status, pass2.stderr).toBe(0);
        expect(pass2.stdout.trim()).toBe('');
      });

      // Live db/v3/ check per PF-1 (asserts against actualSqlFiles.length)
      const liveFiles = await getAllLiveSqlFiles();
      await withEphemeralDb('mig_fresh_live', async ({ dbUrl, db }) => {
        const pass1 = runMigrateSync(LIVE_MIGRATE_SCRIPT, dbUrl);
        expect(pass1.status, pass1.stderr).toBe(0);
        expect(pass1.stdout.trim().split(/\r?\n/)).toEqual(liveFiles.map((f) => `Applied ${f}`));

        const countRes = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`);
        expect(countRes.rows[0]!.n).toBe(liveFiles.length);

        const pass2 = runMigrateSync(LIVE_MIGRATE_SCRIPT, dbUrl);
        expect(pass2.status, pass2.stderr).toBe(0);
        expect(pass2.stdout.trim()).toBe('');
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 45_000);

  it('rolls back both schema changes and schema_migrations entries when 9999_*.sql fails', async () => {
    const { stageDir } = await createStagedBaselineDir();
    try {
      // Case A: fresh DB with 9999 failure rolls back everything including schema_migrations table
      await withEphemeralDb('mig_rb_fresh', async ({ dbUrl, db }) => {
        await writeFile(
          join(stageDir, '9999_fail_fresh.sql'),
          'CREATE TABLE canary_fresh_rb (id INT);\nSELECT 1 / 0;\n',
          'utf8',
        );
        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('division by zero');
        expect(res.stdout).not.toContain('Applied ');

        const check = await db.query<{ users_tbl: string | null; ledger_tbl: string | null; canary_tbl: string | null }>(
          `SELECT to_regclass('public.users')::text AS users_tbl,
                  to_regclass('public.schema_migrations')::text AS ledger_tbl,
                  to_regclass('public.canary_fresh_rb')::text AS canary_tbl`,
        );
        expect(check.rows[0]).toEqual({ users_tbl: null, ledger_tbl: null, canary_tbl: null });
        await unlink(join(stageDir, '9999_fail_fresh.sql'));
      });

      // Case B: already-tracked 53-row DB with 0042 + 9999 failure keeps schema_migrations at 53 rows
      await withEphemeralDb('mig_rb_inc', async ({ dbUrl, db }) => {
        const init = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(init.status, init.stderr).toBe(0);

        await writeFile(
          join(stageDir, '0042_canary_ok.sql'),
          'CREATE TABLE canary_0042_ok (id INT PRIMARY KEY);\n',
          'utf8',
        );
        await writeFile(
          join(stageDir, '9999_fail_inc.sql'),
          'CREATE TABLE canary_9999_fail (id INT);\nSELECT 1 / 0;\n',
          'utf8',
        );

        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('division by zero');
        expect(res.stdout).not.toContain('Applied 0042_canary_ok.sql');

        const check = await db.query<{ count: number; tbl_0042: string | null; tbl_9999: string | null }>(
          `SELECT (SELECT count(*)::int FROM schema_migrations) AS count,
                  to_regclass('public.canary_0042_ok')::text AS tbl_0042,
                  to_regclass('public.canary_9999_fail')::text AS tbl_9999`,
        );
        expect(check.rows[0]).toEqual({ count: 53, tbl_0042: null, tbl_9999: null });
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 45_000);

  it('fails closed with MIGRATION_CHECKSUM_MISMATCH on 1-byte edits, missing tracked files, or baseline disk tampering, while tolerating CRLF', async () => {
    // 1. Tracked file edited by 1 byte (specifically a duplicate-prefix file 0014_trello_oauth.sql)
    {
      const { stageDir } = await createStagedBaselineDir();
      try {
        await withEphemeralDb('mig_csum_edit', async ({ dbUrl, db }) => {
          const pass1 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(pass1.status, pass1.stderr).toBe(0);

          const targetFile = '0014_trello_oauth.sql';
          const original = await readFile(join(stageDir, targetFile), 'utf8');
          await writeFile(join(stageDir, targetFile), `${original}\n-- 1 byte edit\n`, 'utf8');
          await writeFile(
            join(stageDir, '0042_should_not_apply.sql'),
            'CREATE TABLE should_not_apply_after_csum (id INT);\n',
            'utf8',
          );

          const pass2 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(pass2.status).not.toBe(0);
          expect(pass2.stderr).toContain('MIGRATION_CHECKSUM_MISMATCH');
          expect(pass2.stderr).toContain(targetFile);

          const tblCheck = await db.query<{ tbl: string | null; count: number }>(
            `SELECT to_regclass('public.should_not_apply_after_csum')::text AS tbl,
                    (SELECT count(*)::int FROM schema_migrations) AS count`,
          );
          expect(tblCheck.rows[0]).toEqual({ tbl: null, count: 53 });
        });
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // 2. Tracked file missing from disk
    {
      const { stageDir } = await createStagedBaselineDir();
      try {
        await withEphemeralDb('mig_csum_missing', async ({ dbUrl }) => {
          const pass1 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(pass1.status, pass1.stderr).toBe(0);

          const missingFile = '0019_telegram_oauth_and_digest.sql';
          await unlink(join(stageDir, missingFile));

          const pass2 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(pass2.status).not.toBe(0);
          expect(pass2.stderr).toContain('MIGRATION_CHECKSUM_MISMATCH');
          expect(pass2.stderr).toContain(missingFile);
        });
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // 3. Legacy 0041 baseline bootstrap when disk baseline file disagrees with baseline-0041.json
    {
      const { stageDir, baselineFiles } = await createStagedBaselineDir();
      try {
        await withEphemeralDb('mig_csum_base_tamper', async ({ dbUrl, db }) => {
          await applySqlRangeDirectly(db, baselineFiles);

          const tamperedFile = '0041_telegram_team_scope_per_workspace.sql';
          const original = await readFile(join(stageDir, tamperedFile), 'utf8');
          await writeFile(join(stageDir, tamperedFile), `${original}\n-- tampered on disk\n`, 'utf8');

          const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(res.status).not.toBe(0);
          expect(res.stderr).toContain('MIGRATION_CHECKSUM_MISMATCH');
          expect(res.stderr).toContain(tamperedFile);

          const ledgerCheck = await db.query<{ tbl: string | null }>(
            `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
          );
          expect(ledgerCheck.rows[0]?.tbl).toBeNull();
        });
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // 4. CRLF vs LF consistency: rewriting tracked file with CRLF still succeeds as no-op
    {
      const { stageDir } = await createStagedBaselineDir();
      try {
        await withEphemeralDb('mig_csum_crlf', async ({ dbUrl }) => {
          const pass1 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(pass1.status, pass1.stderr).toBe(0);

          const targetFile = '0038_slack_digest_schedule_kind.sql';
          const lfContent = (await readFile(join(stageDir, targetFile), 'utf8')).replace(/\r\n/g, '\n');
          await writeFile(join(stageDir, targetFile), lfContent.replace(/\n/g, '\r\n'), 'utf8');

          const pass2 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(pass2.status, pass2.stderr).toBe(0);
          expect(pass2.stdout.trim()).toBe('');
        });
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }, 60_000);

  it('serializes two concurrent migrate.mjs processes cleanly on both fresh DB and legacy 0041 DB', async () => {
    const { stageDir, baselineFiles } = await createStagedBaselineDir();
    try {
      // Concurrent fresh DB
      await withEphemeralDb('mig_conc_fresh', async ({ dbUrl, db }) => {
        const [a, b] = await Promise.all([
          runMigrateAsync(join(stageDir, 'migrate.mjs'), dbUrl),
          runMigrateAsync(join(stageDir, 'migrate.mjs'), dbUrl),
        ]);
        expect(a.status, a.stderr).toBe(0);
        expect(b.status, b.stderr).toBe(0);

        const stdouts = [a.stdout.trim(), b.stdout.trim()].sort();
        expect(stdouts[0]).toBe('');
        expect(stdouts[1]!.split(/\r?\n/)).toEqual(baselineFiles.map((f) => `Applied ${f}`));

        const countRes = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`);
        expect(countRes.rows[0]!.n).toBe(53);
      });

      // Concurrent legacy 0041 bootstrap + synthetic 0042 pending migration
      await withEphemeralDb('mig_conc_legacy', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await writeFile(
          join(stageDir, '0042_concurrent_pending.sql'),
          'CREATE TABLE concurrent_pending_test (id INT PRIMARY KEY);\n',
          'utf8',
        );

        const [a, b] = await Promise.all([
          runMigrateAsync(join(stageDir, 'migrate.mjs'), dbUrl),
          runMigrateAsync(join(stageDir, 'migrate.mjs'), dbUrl),
        ]);
        expect(a.status, a.stderr).toBe(0);
        expect(b.status, b.stderr).toBe(0);

        const stdouts = [a.stdout.trim(), b.stdout.trim()].sort();
        expect(stdouts).toEqual(['', 'Applied 0042_concurrent_pending.sql']);

        const countRes = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`);
        expect(countRes.rows[0]!.n).toBe(54);
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);

  it('isolates schema_migrations and DDL under non-public search_path even when public.schema_migrations already exists', async () => {
    const ledger = await loadLedgerModule();
    const liveFiles = await getAllLiveSqlFiles();
    const { stageDir, baselineFiles } = await createStagedBaselineDir();

    try {
      await withEphemeralDb('mig_iso_schema', async ({ dbUrl, db }) => {
        // Pre-populate public schema + public.schema_migrations first
        const publicInit = runMigrateSync(LIVE_MIGRATE_SCRIPT, dbUrl);
        expect(publicInit.status, publicInit.stderr).toBe(0);

        // 1. Fresh isolated schema via ?options=-c search_path=iso_test
        await db.query(`CREATE SCHEMA iso_test`);
        const isoUrl = new URL(dbUrl);
        isoUrl.searchParams.set('options', '-c search_path=iso_test');

        const isoPass1 = runMigrateSync(LIVE_MIGRATE_SCRIPT, isoUrl.href);
        expect(isoPass1.status, isoPass1.stderr).toBe(0);
        expect(isoPass1.stdout.trim().split(/\r?\n/)).toEqual(liveFiles.map((f) => `Applied ${f}`));

        const isoTracked = (
          await db.query<{ filename: string }>(`SELECT filename FROM iso_test.schema_migrations ORDER BY filename`)
        ).rows.map((r) => r.filename);
        expect(isoTracked).toEqual(liveFiles);

        const isoTables = (
          await db.query<{
            iso_users: string | null;
            iso_connectors: string | null;
            pub_count: number;
          }>(
            `SELECT to_regclass('iso_test.users')::text AS iso_users,
                    to_regclass('iso_test.external_connectors')::text AS iso_connectors,
                    (SELECT count(*)::int FROM public.schema_migrations) AS pub_count`,
          )
        ).rows[0]!;
        expect(isoTables).toEqual({
          iso_users: 'iso_test.users',
          iso_connectors: 'iso_test.external_connectors',
          pub_count: liveFiles.length,
        });

        const isoPass2 = runMigrateSync(LIVE_MIGRATE_SCRIPT, isoUrl.href);
        expect(isoPass2.status, isoPass2.stderr).toBe(0);
        expect(isoPass2.stdout.trim()).toBe('');

        // 2. Legacy 0041 DB in an isolated non-public schema bootstraps and verifies baseline in that schema
        await db.query(`CREATE SCHEMA iso_legacy`);
        const legacyClient = await db.connect();
        try {
          await legacyClient.query('BEGIN');
          await legacyClient.query(`SET LOCAL search_path TO iso_legacy`);
          for (const file of baselineFiles) {
            const raw = await readFile(join(MIGRATE_DIR, file), 'utf8');
            await legacyClient.query(raw.replace(/^\s*(?:BEGIN|COMMIT)\s*;\s*$/gim, ''));
          }
          await legacyClient.query('COMMIT');
        } catch (error) {
          await legacyClient.query('ROLLBACK').catch(() => {});
          throw error;
        } finally {
          legacyClient.release();
        }

        const isoLegacyUrl = new URL(dbUrl);
        isoLegacyUrl.searchParams.set('options', '-c search_path=iso_legacy');
        const legacyPass1 = runMigrateSync(join(stageDir, 'migrate.mjs'), isoLegacyUrl.href);
        expect(legacyPass1.status, legacyPass1.stderr).toBe(0);
        expect(legacyPass1.stdout.trim()).toBe('');
        const legacyCount = (
          await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM iso_legacy.schema_migrations`)
        ).rows[0]!.n;
        expect(legacyCount).toBe(53);

        // 3. Custom non-'public' schema entry in verifyBaseline manifest is honored even when targetSchema is iso_custom
        await db.query(`CREATE SCHEMA iso_aux; CREATE TABLE iso_aux.aux_tbl (id INT, CHECK (id > 0));`);
        const customManifest = await ledger.loadBaselineManifest(MIGRATE_DIR);
        const checkNameRes = await db.query<{ conname: string; def: string }>(
          `SELECT c.conname::text AS conname, pg_get_constraintdef(c.oid) AS def
           FROM pg_constraint c
           JOIN pg_class cls ON cls.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = cls.relnamespace
           WHERE n.nspname = 'iso_aux' AND cls.relname = 'aux_tbl' AND c.contype = 'c'`,
        );
        const auxCheck = checkNameRes.rows[0]!;
        const directClient = await db.connect();
        try {
          await ledger.verifyBaseline(
            directClient,
            {
              ...customManifest,
              validatedConstraints: [
                ...customManifest.validatedConstraints,
                {
                  schema: 'iso_aux',
                  table: 'aux_tbl',
                  constraint: auxCheck.conname,
                  column: 'id',
                  constraintDef: auxCheck.def,
                },
              ],
            },
            { schema: 'iso_test' },
          );
          await expect(
            ledger.verifyBaseline(
              directClient,
              {
                ...customManifest,
                validatedConstraints: [
                  {
                    schema: 'iso_aux',
                    table: 'aux_tbl',
                    constraint: auxCheck.conname,
                    column: 'id',
                    constraintDef: 'CHECK ((id > 999))',
                  },
                ],
              },
              { schema: 'iso_test' },
            ),
          ).rejects.toMatchObject({ code: 'MIGRATION_BASELINE_INCOMPLETE' });
        } finally {
          directClient.release();
        }

        // 4. Unresolved search_path fails closed with MIGRATION_SCHEMA_UNRESOLVED
        const unresolvedUrl = new URL(dbUrl);
        unresolvedUrl.searchParams.set('options', '-c search_path=does_not_exist');
        const unresolvedRes = runMigrateSync(LIVE_MIGRATE_SCRIPT, unresolvedUrl.href);
        expect(unresolvedRes.status).not.toBe(0);
        expect(unresolvedRes.stderr).toContain('MIGRATION_SCHEMA_UNRESOLVED');

        // 5. Explicit options.schema with non-identifier character ("iso-quoted") isolates DDL/ledger and restores search_path
        await db.query(`CREATE SCHEMA "iso-quoted"`);
        const optClient = await db.connect();
        try {
          await optClient.query('BEGIN');
          const optPass1 = await ledger.applyPending(optClient, stageDir, { schema: 'iso-quoted' });
          expect(optPass1.mode).toBe('fresh');
          expect(optPass1.applied).toEqual(baselineFiles);
          const optPass2 = await ledger.applyPending(optClient, stageDir, { schema: 'iso-quoted' });
          expect(optPass2).toEqual({ mode: 'incremental', applied: [], bootstrapped: false });
          await optClient.query('COMMIT');

          const restoredSchema = (
            await optClient.query<{ cur: string }>(`SELECT current_schema()::text AS cur`)
          ).rows[0]!.cur;
          expect(restoredSchema).toBe('public');
          const quotedCount = (
            await optClient.query<{ n: number }>(`SELECT count(*)::int AS n FROM "iso-quoted".schema_migrations`)
          ).rows[0]!.n;
          expect(quotedCount).toBe(53);
        } catch (error) {
          await optClient.query('ROLLBACK').catch(() => {});
          throw error;
        } finally {
          optClient.release();
        }
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);

  it('rejects a pre-existing empty schema_migrations table on an incomplete DB stopped at 0038 without replaying 0001', async () => {
    const { stageDir, baselineFiles } = await createStagedBaselineDir();
    try {
      await withEphemeralDb('mig_empty_ledger_0038', async ({ dbUrl, db }) => {
        const subset = baselineFiles.filter((f) => Number(f.slice(0, 4)) <= 38);
        await applySqlRangeDirectly(db, subset);

        await db.query(`
          CREATE TABLE public.schema_migrations (
            filename TEXT PRIMARY KEY,
            sha256 TEXT NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(res.stderr).not.toContain('already exists');

        const ledgerCount = (
          await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.schema_migrations`)
        ).rows[0]!.n;
        expect(ledgerCount).toBe(0);
      });

      // Valid 0041 DB with pre-existing empty schema_migrations bootstraps 53 rows instead of replaying 0001
      await withEphemeralDb('mig_empty_ledger_0041', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);

        await db.query(`
          CREATE TABLE public.schema_migrations (
            filename TEXT PRIMARY KEY,
            sha256 TEXT NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        `);

        const pass1 = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(pass1.status, pass1.stderr).toBe(0);
        expect(pass1.stdout.trim()).toBe('');

        const ledgerCount = (
          await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.schema_migrations`)
        ).rows[0]!.n;
        expect(ledgerCount).toBe(53);
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);

  it('P1-01: rejects leave-one-out middle migrations (0021_jira_oauth_token, 0002_v3_invariants, 0012_mycalendar, 0008_account_google_email, 0035_sheets_gas_r2) and missing single column/trigger/function', async () => {
    const { stageDir, baselineFiles } = await createStagedBaselineDir();
    try {
      const leaveOneOutCases: Array<{ skippedFile: string; expectedTokens: string[] }> = [
        {
          skippedFile: '0021_jira_oauth_token.sql',
          expectedTokens: [
            'jira_oauth_grants.status_reason',
            'jira_oauth_grants.refresh_attempt_id',
            'jira_oauth_grants.refresh_started_at',
            'jira_grant_sites.scopes',
            'idx_jira_oauth_grants_account',
          ],
        },
        {
          skippedFile: '0002_v3_invariants.sql',
          expectedTokens: ['ux_plans_one_pending_per_conversation'],
        },
        {
          skippedFile: '0012_mycalendar_personal_connections.sql',
          expectedTokens: ['service_credentials_mycalendar_owner_check'],
        },
        {
          // 0021_calendar_digest_delivery.sql's delivery_started_at is re-added by 0033, so 0008 tests true single-column leave-one-out
          // while the dropped-column check below directly verifies schedule_runs.delivery_started_at enforcement.
          skippedFile: '0008_account_google_email.sql',
          expectedTokens: ['users.google_email'],
        },
        {
          skippedFile: '0035_sheets_gas_r2_remediation.sql',
          expectedTokens: [
            'sheets_append_leases',
            'trg_schedule_runs_capture_dispatched_config',
            'capture_schedule_run_dispatched_config',
          ],
        },
      ];

      for (const testCase of leaveOneOutCases) {
        await withEphemeralDb('mig_loo', async ({ dbUrl, db }) => {
          const subset = baselineFiles.filter((f) => f !== testCase.skippedFile);
          expect(subset).toHaveLength(52);
          await applySqlRangeDirectly(db, subset);

          const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(res.status, `expected failure when skipping ${testCase.skippedFile}`).not.toBe(0);
          expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
          for (const token of testCase.expectedTokens) {
            expect(res.stderr).toContain(token);
          }

          const ledgerCheck = await db.query<{ tbl: string | null }>(
            `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
          );
          expect(ledgerCheck.rows[0]?.tbl).toBeNull();
        });
      }

      // Also verify dropping ONLY schedule_runs.delivery_started_at (0021_calendar_digest_delivery), 0035 trigger, or 0035 function fails closed
      await withEphemeralDb('mig_drop_col', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(`ALTER TABLE schedule_runs DROP COLUMN delivery_started_at`);

        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(res.stderr).toContain('schedule_runs.delivery_started_at');

        const ledgerCheck = await db.query<{ tbl: string | null }>(
          `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
        );
        expect(ledgerCheck.rows[0]?.tbl).toBeNull();
      });
      await withEphemeralDb('mig_drop_trig', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(`DROP TRIGGER trg_schedule_runs_capture_dispatched_config ON schedule_runs`);

        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(res.stderr).toContain('trg_schedule_runs_capture_dispatched_config');

        const ledgerCheck = await db.query<{ tbl: string | null }>(
          `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
        );
        expect(ledgerCheck.rows[0]?.tbl).toBeNull();
      });

      await withEphemeralDb('mig_drop_fn', async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(`
          DROP TRIGGER trg_schedule_runs_capture_dispatched_config ON schedule_runs;
          DROP FUNCTION capture_schedule_run_dispatched_config();
        `);

        const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(res.stderr).toContain('capture_schedule_run_dispatched_config');

        const ledgerCheck = await db.query<{ tbl: string | null }>(
          `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
        );
        expect(ledgerCheck.rows[0]?.tbl).toBeNull();
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 120_000);

  it('P1-02: fails closed on missing baseline files on fresh/empty-ledger DBs and rejects out-of-order pending migrations', async () => {
    const ledger = await loadLedgerModule();

    // 1. Fresh DB with staged dir missing 0038_slack_digest_schedule_kind.sql (even with 0042 present)
    {
      const { stageDir } = await createStagedBaselineDir();
      try {
        await copyFile(
          join(MIGRATE_DIR, '0042_plugin_external_connectors.sql'),
          join(stageDir, '0042_plugin_external_connectors.sql'),
        );
        await unlink(join(stageDir, '0038_slack_digest_schedule_kind.sql'));

        await withEphemeralDb('mig_fresh_miss38', async ({ dbUrl, db }) => {
          const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(res.status).not.toBe(0);
          expect(res.stderr).toContain('MIGRATION_CHECKSUM_MISMATCH');
          expect(res.stderr).toContain('0038_slack_digest_schedule_kind.sql');

          const check = await db.query<{ users_tbl: string | null; ledger_tbl: string | null }>(
            `SELECT to_regclass('public.users')::text AS users_tbl,
                    to_regclass('public.schema_migrations')::text AS ledger_tbl`,
          );
          expect(check.rows[0]).toEqual({ users_tbl: null, ledger_tbl: null });
        });

        // 2. Empty DB with pre-existing empty schema_migrations table and missing 0038
        await withEphemeralDb('mig_empty_ledger_miss38', async ({ dbUrl, db }) => {
          await db.query(`
            CREATE TABLE public.schema_migrations (
              filename TEXT PRIMARY KEY,
              sha256 TEXT NOT NULL,
              applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
          `);

          const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(res.status).not.toBe(0);
          expect(res.stderr).toContain('MIGRATION_CHECKSUM_MISMATCH');
          expect(res.stderr).toContain('0038_slack_digest_schedule_kind.sql');

          const check = await db.query<{ users_tbl: string | null; ledger_count: number }>(
            `SELECT to_regclass('public.users')::text AS users_tbl,
                    (SELECT count(*)::int FROM public.schema_migrations) AS ledger_count`,
          );
          expect(check.rows[0]).toEqual({ users_tbl: null, ledger_count: 0 });
        });
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // 3. Fresh DB with non-baseline file sorting <= latestBaseline fails closed with MIGRATION_OUT_OF_ORDER
    {
      const { stageDir } = await createStagedBaselineDir();
      try {
        await writeFile(
          join(stageDir, '0041_injected_before_baseline.sql'),
          'CREATE TABLE should_not_exist_out_of_order (id INT);\n',
          'utf8',
        );
        await withEphemeralDb('mig_fresh_ooo', async ({ dbUrl, db }) => {
          const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(res.status).not.toBe(0);
          expect(res.stderr).toContain('MIGRATION_OUT_OF_ORDER');
          expect(res.stderr).toContain('0041_injected_before_baseline.sql');

          const check = await db.query<{ users_tbl: string | null; ledger_tbl: string | null }>(
            `SELECT to_regclass('public.users')::text AS users_tbl,
                    to_regclass('public.schema_migrations')::text AS ledger_tbl`,
          );
          expect(check.rows[0]).toEqual({ users_tbl: null, ledger_tbl: null });
        });
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // 4. Incremental DB that already has 0042 recorded (without 0038 in ledger) when 0038 is restored on disk
    {
      const { stageDir, baselineFiles } = await createStagedBaselineDir();
      try {
        await copyFile(
          join(MIGRATE_DIR, '0042_plugin_external_connectors.sql'),
          join(stageDir, '0042_plugin_external_connectors.sql'),
        );

        await withEphemeralDb('mig_inc_ooo38', async ({ dbUrl, db }) => {
          const appliedWithout38 = [
            ...baselineFiles.filter((f) => f !== '0038_slack_digest_schedule_kind.sql'),
            '0042_plugin_external_connectors.sql',
          ];
          await applySqlRangeDirectly(db, appliedWithout38);
          await db.query(`
            CREATE TABLE public.schema_migrations (
              filename TEXT PRIMARY KEY,
              sha256 TEXT NOT NULL,
              applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
          `);
          for (const filename of appliedWithout38) {
            const raw = await readFile(join(stageDir, filename), 'utf8');
            const sha256 = ledger.computeMigrationSha256(raw);
            await db.query(`INSERT INTO public.schema_migrations (filename, sha256) VALUES ($1, $2)`, [
              filename,
              sha256,
            ]);
          }

          const res = runMigrateSync(join(stageDir, 'migrate.mjs'), dbUrl);
          expect(res.status).not.toBe(0);
          expect(res.stderr).toContain('MIGRATION_OUT_OF_ORDER');
          expect(res.stderr).toContain('0038_slack_digest_schedule_kind.sql');
          expect(res.stderr).toContain('0042_plugin_external_connectors.sql');

          const trackedRows = (
            await db.query<{ filename: string }>(`SELECT filename FROM public.schema_migrations ORDER BY filename`)
          ).rows.map((r) => r.filename);
          expect(trackedRows).toHaveLength(53);
          expect(trackedRows).not.toContain('0038_slack_digest_schedule_kind.sql');

          // 0038 must NOT have run: schedules STILL accepts kind = 'digest'
          const userId = (
            await db.query<{ id: string }>(
              `INSERT INTO users (email, name) VALUES ('ooo@example.test', 'OOO') RETURNING id`,
            )
          ).rows[0]!.id;
          const convId = (
            await db.query<{ id: string }>(
              `INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`,
              [userId],
            )
          ).rows[0]!.id;
          await db.query(
            `INSERT INTO schedules (
               user_id, conv_id, name, request, recurrence, services, status, kind,
               digest_config, digest_config_hash, digest_approved_at
             )
             VALUES ($1, $2, 'Keep Digest', 'r', '{"type":"daily","time":"08:00"}'::jsonb,
                     '{external}', 'paused', 'digest', '{}'::jsonb, $3, now())`,
            [userId, convId, 'a'.repeat(64)],
          );
        });
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }, 60_000);

  it('P2-01: pins search_path strictly to resolved schema even when connection search_path includes multiple schemas (dualpath, public)', async () => {
    const ledger = await loadLedgerModule();
    const liveFiles = await getAllLiveSqlFiles();
    const { stageDir, baselineFiles } = await createStagedBaselineDir();

    try {
      await withEphemeralDb('mig_dualpath', async ({ dbUrl, db }) => {
        // Pre-populate public schema with 0001..0042 (public.service_credentials exists)
        const pubInit = runMigrateSync(LIVE_MIGRATE_SCRIPT, dbUrl);
        expect(pubInit.status, pubInit.stderr).toBe(0);

        // Case A: Legacy bootstrap with dualpath missing dualpath.service_credentials under search_path=dualpath,public
        await db.query(`CREATE SCHEMA dualpath`);
        const caseAClient = await db.connect();
        try {
          await caseAClient.query('BEGIN');
          await caseAClient.query(`SET LOCAL search_path TO dualpath`);
          for (const file of baselineFiles) {
            const raw = await readFile(join(MIGRATE_DIR, file), 'utf8');
            await caseAClient.query(raw.replace(/^\s*(?:BEGIN|COMMIT)\s*;\s*$/gim, ''));
          }
          await caseAClient.query(`DROP TABLE dualpath.service_credentials`);
          await caseAClient.query('COMMIT');
        } catch (error) {
          await caseAClient.query('ROLLBACK').catch(() => {});
          throw error;
        } finally {
          caseAClient.release();
        }

        const dualUrl = new URL(dbUrl);
        dualUrl.searchParams.set('options', '-c search_path=dualpath,public');
        const caseARes = runMigrateSync(LIVE_MIGRATE_SCRIPT, dualUrl.href);
        expect(caseARes.status).not.toBe(0);
        expect(caseARes.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(caseARes.stderr).toContain('dualpath.service_credentials');

        const caseACheck = (
          await db.query<{ ledger_tbl: string | null; lease_tbl: string | null }>(
            `SELECT to_regclass('dualpath.schema_migrations')::text AS ledger_tbl,
                    to_regclass('dualpath.credential_refresh_leases')::text AS lease_tbl`,
          )
        ).rows[0]!;
        expect(caseACheck).toEqual({ ledger_tbl: null, lease_tbl: null });

        // Case B: Incremental DDL execution under search_path=dualpath_inc,public with missing dualpath_inc.service_credentials
        await db.query(`CREATE SCHEMA dualpath_inc`);
        const incInitUrl = new URL(dbUrl);
        incInitUrl.searchParams.set('options', '-c search_path=dualpath_inc');
        const incInit = runMigrateSync(join(stageDir, 'migrate.mjs'), incInitUrl.href);
        expect(incInit.status, incInit.stderr).toBe(0);
        await db.query(`DROP TABLE dualpath_inc.service_credentials`);

        const dualIncUrl = new URL(dbUrl);
        dualIncUrl.searchParams.set('options', '-c search_path=dualpath_inc,public');
        const caseBRes = runMigrateSync(LIVE_MIGRATE_SCRIPT, dualIncUrl.href);
        expect(caseBRes.status).not.toBe(0);

        const caseBCheck = (
          await db.query<{ ledger_count: number; lease_tbl: string | null; cross_fk_count: number }>(
            `SELECT (SELECT count(*)::int FROM dualpath_inc.schema_migrations) AS ledger_count,
                    to_regclass('dualpath_inc.credential_refresh_leases')::text AS lease_tbl,
                    (SELECT count(*)::int
                     FROM pg_constraint c
                     JOIN pg_class src ON src.oid = c.conrelid
                     JOIN pg_namespace nsrc ON nsrc.oid = src.relnamespace
                     JOIN pg_class tgt ON tgt.oid = c.confrelid
                     JOIN pg_namespace ntgt ON ntgt.oid = tgt.relnamespace
                     WHERE c.contype = 'f' AND nsrc.nspname = 'dualpath_inc' AND ntgt.nspname <> 'dualpath_inc') AS cross_fk_count`,
          )
        ).rows[0]!;
        expect(caseBCheck).toEqual({ ledger_count: 53, lease_tbl: null, cross_fk_count: 0 });

        // Case C: Valid fresh dualpath with search_path=dualpath_valid,public + direct applyPending restores prevSearchPath
        await db.query(`CREATE SCHEMA dualpath_valid`);
        const dualValidUrl = new URL(dbUrl);
        dualValidUrl.searchParams.set('options', '-c search_path=dualpath_valid,public');
        const caseCRes = runMigrateSync(LIVE_MIGRATE_SCRIPT, dualValidUrl.href);
        expect(caseCRes.status, caseCRes.stderr).toBe(0);
        expect(caseCRes.stdout.trim().split(/\r?\n/)).toEqual(liveFiles.map((f) => `Applied ${f}`));

        const fkStats = (
          await db.query<{ total_fks: number; cross_fks: number }>(
            `SELECT count(*)::int AS total_fks,
                    count(*) FILTER (WHERE ntgt.nspname <> 'dualpath_valid')::int AS cross_fks
             FROM pg_constraint c
             JOIN pg_class src ON src.oid = c.conrelid
             JOIN pg_namespace nsrc ON nsrc.oid = src.relnamespace
             JOIN pg_class tgt ON tgt.oid = c.confrelid
             JOIN pg_namespace ntgt ON ntgt.oid = tgt.relnamespace
             WHERE c.contype = 'f' AND nsrc.nspname = 'dualpath_valid'`,
          )
        ).rows[0]!;
        expect(fkStats.total_fks).toBeGreaterThan(0);
        expect(fkStats.cross_fks).toBe(0);

        // Direct applyPending without options.schema on connection with search_path=dualpath_direct,public restores search_path
        await db.query(`CREATE SCHEMA dualpath_direct`);
        const dualDirectUrl = new URL(dbUrl);
        dualDirectUrl.searchParams.set('options', '-c search_path=dualpath_direct,public');
        const directPool = new pg.Pool({ connectionString: dualDirectUrl.href, max: 1 });
        directPool.on('error', () => {});
        try {
          const directClient = await directPool.connect();
          try {
            const beforeSp = (
              await directClient.query<{ sp: string }>(`SELECT current_setting('search_path') AS sp`)
            ).rows[0]!.sp;
            expect(beforeSp).toContain('dualpath_direct');
            expect(beforeSp).toContain('public');

            await directClient.query('BEGIN');
            const applyRes = await ledger.applyPending(directClient, MIGRATE_DIR);
            expect(applyRes).toEqual({ mode: 'fresh', applied: liveFiles, bootstrapped: false });
            await directClient.query('COMMIT');

            const afterSp = (
              await directClient.query<{ sp: string }>(`SELECT current_setting('search_path') AS sp`)
            ).rows[0]!.sp;
            expect(afterSp).toBe(beforeSp);
          } catch (error) {
            await directClient.query('ROLLBACK').catch(() => {});
            throw error;
          } finally {
            directClient.release();
          }
        } finally {
          await directPool.end();
        }
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 120_000);

  it('P2-02: rejects stale or tampered unique index definitions on baseline 0041 and allows CredentialRepo.upsertCredentials after valid upgrade', async () => {
    const ledger = await loadLedgerModule();
    const baselineFiles = await getBaselineSqlFiles();
    const liveFiles = await getAllLiveSqlFiles();
    expect(liveFiles).toContain('0042_plugin_external_connectors.sql');

    // Case 1: Old 0002 2-column ux_service_credentials_service_owner (service, user_id) NULLS NOT DISTINCT
    await withEphemeralDb('mig_p202_2col', async ({ dbUrl, db }) => {
      await applySqlRangeDirectly(db, baselineFiles);
      await db.query(`
        DROP INDEX ux_service_credentials_service_owner;
        CREATE UNIQUE INDEX ux_service_credentials_service_owner
          ON service_credentials (service, user_id) NULLS NOT DISTINCT;
      `);

      const res = runMigrateSync(LIVE_MIGRATE_SCRIPT, dbUrl);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
      expect(res.stderr).toContain('ux_service_credentials_service_owner');
      expect(res.stderr).toContain('keyExpressions');

      const ledgerCheck = await db.query<{ tbl: string | null }>(
        `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
      );
      expect(ledgerCheck.rows[0]?.tbl).toBeNull();

      // Custom manifests omitting optional index structural fields remain backward-compatible
      const client = await db.connect();
      try {
        await ledger.verifyBaseline(client, {
          version: 'custom',
          files: [],
          landmarkTables: ['service_credentials'],
          landmarkIndexes: [{ table: 'service_credentials', index: 'ux_service_credentials_service_owner' }],
          validatedConstraints: [],
        });
        await ledger.verifyBaseline(client, {
          version: 'custom-map',
          files: [],
          landmarkTables: ['service_credentials'],
          landmarkIndexes: { service_credentials: ['ux_service_credentials_service_owner'] },
          validatedConstraints: [],
        });
      } finally {
        client.release();
      }
    });

    // Case 2: 3-column ux_service_credentials_service_owner missing NULLS NOT DISTINCT
    await withEphemeralDb('mig_p202_no_nnd', async ({ dbUrl, db }) => {
      await applySqlRangeDirectly(db, baselineFiles);
      await db.query(`
        DROP INDEX ux_service_credentials_service_owner;
        CREATE UNIQUE INDEX ux_service_credentials_service_owner
          ON service_credentials (service, user_id, workspace_id);
      `);

      const res = runMigrateSync(LIVE_MIGRATE_SCRIPT, dbUrl);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
      expect(res.stderr).toContain('ux_service_credentials_service_owner');
      expect(res.stderr).toContain('nullsNotDistinct');

      const ledgerCheck = await db.query<{ tbl: string | null }>(
        `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
      );
      expect(ledgerCheck.rows[0]?.tbl).toBeNull();
    });

    // Case 3: Structural tamper variants (non-unique, expression swap, unexpected predicate, missing partial predicate)
    const tamperVariants: Array<{
      dbPrefix: string;
      ddl: string;
      expectedIndex: string;
      expectedToken: string;
    }> = [
      {
        dbPrefix: 'mig_p202_nonuniq',
        ddl: `
          DROP INDEX ux_service_credentials_service_owner;
          CREATE INDEX ux_service_credentials_service_owner
            ON service_credentials (service, user_id, workspace_id);
        `,
        expectedIndex: 'ux_service_credentials_service_owner',
        expectedToken: 'unique',
      },
      {
        dbPrefix: 'mig_p202_expr',
        ddl: `
          DROP INDEX ux_service_credentials_service_owner;
          CREATE UNIQUE INDEX ux_service_credentials_service_owner
            ON service_credentials (lower(service), user_id, workspace_id) NULLS NOT DISTINCT;
        `,
        expectedIndex: 'ux_service_credentials_service_owner',
        expectedToken: 'keyExpressions',
      },
      {
        dbPrefix: 'mig_p202_extra_pred',
        ddl: `
          DROP INDEX ux_service_credentials_service_owner;
          CREATE UNIQUE INDEX ux_service_credentials_service_owner
            ON service_credentials (service, user_id, workspace_id) NULLS NOT DISTINCT
            WHERE workspace_id IS NOT NULL;
        `,
        expectedIndex: 'ux_service_credentials_service_owner',
        expectedToken: 'predicate',
      },
      {
        dbPrefix: 'mig_p202_miss_pred',
        ddl: `
          DROP INDEX ux_plans_one_pending_per_conversation;
          CREATE UNIQUE INDEX ux_plans_one_pending_per_conversation
            ON plans (conv_id);
        `,
        expectedIndex: 'ux_plans_one_pending_per_conversation',
        expectedToken: 'predicate',
      },
    ];

    for (const variant of tamperVariants) {
      await withEphemeralDb(variant.dbPrefix, async ({ dbUrl, db }) => {
        await applySqlRangeDirectly(db, baselineFiles);
        await db.query(variant.ddl);

        const res = runMigrateSync(LIVE_MIGRATE_SCRIPT, dbUrl);
        expect(res.status, `expected failure for ${variant.dbPrefix}`).not.toBe(0);
        expect(res.stderr).toContain('MIGRATION_BASELINE_INCOMPLETE');
        expect(res.stderr).toContain(variant.expectedIndex);
        expect(res.stderr).toContain(variant.expectedToken);

        const ledgerCheck = await db.query<{ tbl: string | null }>(
          `SELECT to_regclass('public.schema_migrations')::text AS tbl`,
        );
        expect(ledgerCheck.rows[0]?.tbl).toBeNull();
      });
    }

    // Case 4: Valid 0041 DB upgrades via live migrate.mjs and real CredentialRepo.upsertCredentials succeeds twice with workspaceId = null
    await withEphemeralDb('mig_p202_valid', async ({ dbUrl, db }) => {
      await applySqlRangeDirectly(db, baselineFiles);

      const res = runMigrateSync(LIVE_MIGRATE_SCRIPT, dbUrl);
      expect(res.status, res.stderr).toBe(0);
      const expectedPending = liveFiles.filter((file) => !baselineFiles.includes(file));
      expect(res.stdout.trim().split(/\r?\n/)).toEqual(expectedPending.map((file) => `Applied ${file}`));

      const ledgerCount = (
        await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`)
      ).rows[0]!.n;
      expect(ledgerCount).toBe(liveFiles.length);

      const credentials = new CredentialRepo(db);
      const first = await credentials.upsertCredentials('slack', 'v1:iv1:tag1:cipher1', 'active', undefined, null);
      const second = await credentials.upsertCredentials('slack', 'v1:iv2:tag2:cipher2', 'active', undefined, null);
      expect(first.service).toBe('slack');
      expect(second.service).toBe('slack');
      expect(second.workspaceId).toBeNull();
      expect(second.config).toBe('v1:iv2:tag2:cipher2');

      const stored = (
        await db.query<{ config: string; user_id: string | null; workspace_id: string | null }>(
          `SELECT config, user_id, workspace_id
           FROM service_credentials
           WHERE service = 'slack' AND user_id IS NULL AND workspace_id IS NULL`,
        )
      ).rows;
      expect(stored).toHaveLength(1);
      expect(stored[0]).toEqual({
        config: 'v1:iv2:tag2:cipher2',
        user_id: null,
        workspace_id: null,
      });

      const totalCredentials = (
        await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM service_credentials`)
      ).rows[0]!.n;
      expect(totalCredentials).toBe(1);

      // Verify schema-agnostic unique index checking on a quoted non-public schema ("iso-p202")
      await db.query(`
        CREATE SCHEMA "iso-p202";
        CREATE TABLE "iso-p202".iso_items (k TEXT, scope TEXT);
        CREATE UNIQUE INDEX ux_iso_items_k_scope
          ON "iso-p202".iso_items (k, scope) NULLS NOT DISTINCT;
      `);
      const isoClient = await db.connect();
      try {
        await ledger.verifyBaseline(
          isoClient,
          {
            version: 'custom-iso',
            files: [],
            landmarkTables: ['iso_items'],
            landmarkIndexes: [
              {
                table: 'iso_items',
                index: 'ux_iso_items_k_scope',
                unique: true,
                nullsNotDistinct: true,
                accessMethod: 'btree',
                keyExpressions: ['k', 'scope'],
                predicate: null,
              },
            ],
            validatedConstraints: [],
          },
          { schema: 'iso-p202' },
        );
        await expect(
          ledger.verifyBaseline(
            isoClient,
            {
              version: 'custom-iso-mismatch',
              files: [],
              landmarkTables: ['iso_items'],
              landmarkIndexes: [
                {
                  table: 'iso_items',
                  index: 'ux_iso_items_k_scope',
                  unique: true,
                  nullsNotDistinct: false,
                  accessMethod: 'btree',
                  keyExpressions: ['k', 'scope'],
                  predicate: null,
                },
              ],
              validatedConstraints: [],
            },
            { schema: 'iso-p202' },
          ),
        ).rejects.toMatchObject({ code: 'MIGRATION_BASELINE_INCOMPLETE' });
      } finally {
        isoClient.release();
      }
    });
  }, 120_000);
});
