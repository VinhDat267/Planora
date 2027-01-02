import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const FORBIDDEN_PG_OVERRIDE_VARS = [
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGUSER',
  'PGPASSWORD',
  'PGPASSFILE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'PGOPTIONS',
  'PGSSLMODE',
  'PGSSLNEGOTIATION',
  'PGREPLICATION',
  'PGSSLROOTCERT',
  'PGSSLCERT',
  'PGSSLKEY',
];

const CANONICAL_CI_DB_URL_RE =
  /^postgresql:\/\/ati_v3:[^@/?#%\s\x00-\x1f\x7f]+@127\.0\.0\.1:5432\/ati_v3$/;

/**
 * Synchronously validates that the process environment targets ONLY the dedicated
 * GitHub Actions CI PostgreSQL 16 test database (`postgresql://ati_v3:***@127.0.0.1:5432/ati_v3`).
 * Never loads `.env` and never includes raw URLs, credentials, or parser errors in thrown messages.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ checkDotEnv?: boolean; checkDirs?: readonly string[] }} [options]
 */
export function assertPhase6TestDb(env = process.env, options = {}) {
  if (!env || typeof env !== 'object') {
    throw new Error('Phase 6 DB guard: missing environment object.');
  }

  if (env.CI !== 'true' || env.GITHUB_ACTIONS !== 'true') {
    throw new Error(
      'Phase 6 DB guard: PostgreSQL migrations/tests require GitHub Actions CI runner (CI=true and GITHUB_ACTIONS=true).',
    );
  }

  for (const varName of FORBIDDEN_PG_OVERRIDE_VARS) {
    const val = env[varName];
    if (typeof val === 'string' && val.length > 0) {
      throw new Error(
        `Phase 6 DB guard: endpoint override environment variable '${varName}' is forbidden.`,
      );
    }
  }

  const rawUrl = env.DATABASE_URL;
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('Phase 6 DB guard: DATABASE_URL must be explicitly set and non-empty.');
  }

  if (/[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    throw new Error(
      'Phase 6 DB guard: DATABASE_URL must not contain whitespace or control characters.',
    );
  }

  if (rawUrl.includes('?')) {
    throw new Error('Phase 6 DB guard: DATABASE_URL must not contain query parameters.');
  }
  if (rawUrl.includes('#')) {
    throw new Error('Phase 6 DB guard: DATABASE_URL must not contain a URL fragment.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Phase 6 DB guard: DATABASE_URL is not a valid connection URL.');
  }

  if (parsed.protocol !== 'postgresql:') {
    throw new Error('Phase 6 DB guard: DATABASE_URL protocol must be strictly "postgresql:".');
  }

  if (parsed.hostname !== '127.0.0.1') {
    throw new Error('Phase 6 DB guard: DATABASE_URL host must be strictly "127.0.0.1".');
  }

  if (parsed.port === '55533') {
    throw new Error('Phase 6 DB guard: runtime database port 55533 is strictly forbidden.');
  }
  if (parsed.port !== '5432') {
    throw new Error('Phase 6 DB guard: DATABASE_URL port must be strictly "5432".');
  }

  if (parsed.pathname !== '/ati_v3') {
    throw new Error('Phase 6 DB guard: DATABASE_URL database path must be strictly "/ati_v3".');
  }

  if (parsed.username !== 'ati_v3') {
    throw new Error('Phase 6 DB guard: DATABASE_URL user must be strictly "ati_v3".');
  }

  if (!parsed.password) {
    throw new Error('Phase 6 DB guard: DATABASE_URL must include the CI test password.');
  }

  if (parsed.search !== '') {
    throw new Error('Phase 6 DB guard: DATABASE_URL must not contain query parameters.');
  }
  if (parsed.hash !== '') {
    throw new Error('Phase 6 DB guard: DATABASE_URL must not contain a URL fragment.');
  }

  if (!CANONICAL_CI_DB_URL_RE.test(rawUrl)) {
    throw new Error(
      'Phase 6 DB guard: DATABASE_URL does not match canonical CI connection format.',
    );
  }

  if (options?.checkDotEnv === true) {
    const scriptRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const dirsToCheck = options.checkDirs
      ? [...options.checkDirs]
      : [process.cwd(), scriptRepoRoot, env.PHASE6_BASE_DIR, env.PHASE6_HEAD_DIR].filter(
          (d) => typeof d === 'string' && d.trim().length > 0,
        );
    const seen = new Set();
    for (const dir of dirsToCheck) {
      const normalized = resolve(dir);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      if (existsSync(resolve(normalized, '.env'))) {
        throw new Error(
          'Phase 6 DB guard: unexpected .env file detected in CI checkout directory.',
        );
      }
    }
  }
}

/**
 * Verifies input synchronously via `assertPhase6TestDb(env)` and then confirms the live
 * PostgreSQL server reports major version 16 (`server_version_num` 160000..169999) on
 * database `ati_v3` as user `ati_v3`, always closing the connection before returning.
 */
export async function verifyPhase6Server(env = process.env, options = {}) {
  assertPhase6TestDb(env, {
    checkDotEnv: options?.checkDotEnv === true,
    checkDirs: options?.checkDirs,
  });

  const client = options.createClient
    ? options.createClient(env.DATABASE_URL)
    : new pg.Client({
        connectionString: env.DATABASE_URL,
        connectionTimeoutMillis: 5000,
      });

  try {
    await client.connect();
    const res = await client.query(
      "SELECT current_setting('server_version_num') AS server_version_num, current_database() AS db_name, current_user AS db_user",
    );
    const row = res?.rows?.[0];
    const versionNum = Number(row?.server_version_num ?? 0);
    if (!Number.isInteger(versionNum) || versionNum < 160000 || versionNum >= 170000) {
      throw new Error(
        `Phase 6 DB guard: expected PostgreSQL 16 (server_version_num 160000..169999), got ${String(row?.server_version_num ?? 'unknown')}.`,
      );
    }
    if (row?.db_name !== 'ati_v3' || row?.db_user !== 'ati_v3') {
      throw new Error(
        'Phase 6 DB guard: connected database or user does not match CI target ati_v3.',
      );
    }
  } finally {
    await client.end().catch(() => {});
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectExecution) {
  verifyPhase6Server(process.env, { checkDotEnv: true }).catch((err) => {
    const msg = err instanceof Error ? err.message : 'Phase 6 DB guard failed.';
    console.error(msg);
    process.exit(1);
  });
}
