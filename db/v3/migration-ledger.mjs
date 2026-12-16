import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const MIGRATION_FILE_PATTERN = /^\d{4}_.*\.sql$/;
const BUNDLED_BASELINE_URL = new URL('./baseline-0041.json', import.meta.url);

const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

function createCodedError(code, message, extras = {}) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  Object.assign(error, extras);
  return error;
}

/**
 * Normalizes SQL line endings to LF before hashing so SHA-256 matches across Windows and POSIX checkouts.
 */
export function normalizeSqlForHash(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Computes the hex SHA-256 checksum of LF-normalized UTF-8 SQL text.
 */
export function computeMigrationSha256(raw) {
  return createHash('sha256').update(normalizeSqlForHash(raw), 'utf8').digest('hex');
}

/**
 * Normalizes PostgreSQL pg_get_constraintdef output whitespace for stable comparisons.
 */
export function normalizeConstraintDef(def) {
  return String(def).replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

/**
 * Strips standalone top-level BEGIN;/COMMIT; lines so each migration stays within the outer transaction.
 */
function stripTopLevelTransactions(raw) {
  return raw.replace(/^\s*(?:BEGIN|COMMIT)\s*;\s*$/gim, '');
}

/**
 * Loads baseline-0041.json from the target directory if present, falling back to the bundled manifest.
 */
export async function loadBaselineManifest(directory) {
  if (directory) {
    try {
      const localRaw = await readFile(join(directory, 'baseline-0041.json'), 'utf8');
      return JSON.parse(localRaw);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
  }
  const bundledRaw = await readFile(BUNDLED_BASELINE_URL, 'utf8');
  return JSON.parse(bundledRaw);
}

/**
 * Verifies an untracked non-empty public schema against the full 0041 landmark and constraint fingerprint.
 */
export async function verifyBaseline(client, baselineManifest) {
  const manifest = baselineManifest ?? (await loadBaselineManifest());
  const mismatches = [];

  const landmarkTables = Array.isArray(manifest.landmarkTables) ? manifest.landmarkTables : [];
  if (landmarkTables.length > 0) {
    const tablesRes = await client.query(
      `SELECT c.relname::text AS relname
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p')
         AND c.relname::text = ANY($1::text[])`,
      [landmarkTables],
    );
    const presentTables = new Set(tablesRes.rows.map((row) => row.relname));
    for (const table of landmarkTables) {
      if (!presentTables.has(table)) {
        mismatches.push(`missing table public.${table}`);
      }
    }
  }

  const landmarkColumns = Array.isArray(manifest.landmarkColumns) ? manifest.landmarkColumns : [];
  if (landmarkColumns.length > 0) {
    const columnTables = [...new Set(landmarkColumns.map((entry) => entry.table))];
    const colsRes = await client.query(
      `SELECT c.relname::text AS table_name, a.attname::text AS column_name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p')
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND c.relname::text = ANY($1::text[])`,
      [columnTables],
    );
    const presentColumns = new Set(
      colsRes.rows.map((row) => `${row.table_name}.${row.column_name}`),
    );
    for (const entry of landmarkColumns) {
      if (!presentColumns.has(`${entry.table}.${entry.column}`)) {
        mismatches.push(`missing column public.${entry.table}.${entry.column}`);
      }
    }
  }

  const schedulesKindCheck = manifest.schedulesKindCheck;
  const validatedConstraints = Array.isArray(manifest.validatedConstraints)
    ? manifest.validatedConstraints
    : [];

  const constraintTables = [
    ...new Set([
      ...(schedulesKindCheck ? [schedulesKindCheck.table] : []),
      ...validatedConstraints.map((spec) => spec.table),
    ]),
  ];

  const constraintsByKey = new Map();
  if (constraintTables.length > 0) {
    const consRes = await client.query(
      `SELECT n.nspname::text AS schema_name,
              cls.relname::text AS table_name,
              c.conname::text AS constraint_name,
              c.convalidated AS convalidated,
              pg_get_constraintdef(c.oid) AS constraint_def
       FROM pg_constraint c
       JOIN pg_class cls ON cls.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = cls.relnamespace
       WHERE n.nspname = 'public'
         AND c.contype = 'c'
         AND cls.relname::text = ANY($1::text[])`,
      [constraintTables],
    );
    for (const row of consRes.rows) {
      constraintsByKey.set(`${row.schema_name}.${row.table_name}.${row.constraint_name}`, row);
    }
  }

  if (schedulesKindCheck) {
    const key = `${schedulesKindCheck.schema}.${schedulesKindCheck.table}.${schedulesKindCheck.constraint}`;
    const found = constraintsByKey.get(key);
    if (!found) {
      mismatches.push(`missing constraint ${key}`);
    } else {
      if (!found.convalidated) {
        mismatches.push(`unvalidated constraint ${key}`);
      }
      const normDef = normalizeConstraintDef(found.constraint_def);
      for (const token of schedulesKindCheck.requiredTokens ?? []) {
        if (!normDef.includes(token)) {
          mismatches.push(`constraint ${key} missing required token ${token}`);
        }
      }
    }
  }

  for (const spec of validatedConstraints) {
    const key = `${spec.schema}.${spec.table}.${spec.constraint}`;
    const found = constraintsByKey.get(key);
    if (!found) {
      mismatches.push(`missing constraint ${key}`);
      continue;
    }
    if (!found.convalidated) {
      mismatches.push(`unvalidated constraint ${key}`);
      continue;
    }
    const actualDef = normalizeConstraintDef(found.constraint_def);
    const expectedDef = normalizeConstraintDef(spec.constraintDef);
    if (actualDef !== expectedDef) {
      mismatches.push(`constraint definition mismatch on ${key}: got ${actualDef}`);
    }
  }

  if (mismatches.length > 0) {
    throw createCodedError(
      'MIGRATION_BASELINE_INCOMPLETE',
      `database schema does not match 0041 baseline (${mismatches.join('; ')})`,
      { mismatches },
    );
  }
}

async function readDiskSql(directory, filename, contextLabel) {
  let raw;
  try {
    raw = await readFile(join(directory, filename), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw createCodedError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `${contextLabel} migration "${filename}" is missing from disk`,
        { filename },
      );
    }
    throw error;
  }
  return { raw, sha256: computeMigrationSha256(raw) };
}

async function executeAndTrackFile(client, directory, filename, applied, onApplied) {
  const { raw, sha256 } = await readDiskSql(directory, filename, 'pending');
  const sql = stripTopLevelTransactions(raw);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)', [
    filename,
    sha256,
  ]);
  applied.push(filename);
  onApplied?.(filename);
}

/**
 * Inspects schema_migrations / public relations and applies only unapplied migrations inside the caller's transaction.
 */
export async function applyPending(client, directory, options = {}) {
  const files = (await readdir(directory))
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort();
  const filesSet = new Set(files);

  const stateRes = await client.query(`
    SELECT
      to_regclass('public.schema_migrations') IS NOT NULL AS has_ledger,
      (
        SELECT count(*)::int
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
          AND c.relname <> 'schema_migrations'
      ) AS existing_relation_count
  `);
  const { has_ledger: hasLedger, existing_relation_count: existingRelationCount } = stateRes.rows[0];
  const applied = [];

  if (hasLedger) {
    const trackedRes = await client.query(
      'SELECT filename, sha256 FROM schema_migrations ORDER BY filename',
    );
    const trackedSet = new Set();
    for (const row of trackedRes.rows) {
      trackedSet.add(row.filename);
      if (!filesSet.has(row.filename)) {
        throw createCodedError(
          'MIGRATION_CHECKSUM_MISMATCH',
          `tracked migration "${row.filename}" is missing from disk`,
          { filename: row.filename },
        );
      }
      const { sha256 } = await readDiskSql(directory, row.filename, 'tracked');
      if (sha256 !== row.sha256) {
        throw createCodedError(
          'MIGRATION_CHECKSUM_MISMATCH',
          `checksum mismatch for "${row.filename}" (expected ${row.sha256}, got ${sha256})`,
          { filename: row.filename, expectedSha256: row.sha256, actualSha256: sha256 },
        );
      }
    }

    for (const file of files) {
      if (trackedSet.has(file)) continue;
      await executeAndTrackFile(client, directory, file, applied, options.onApplied);
    }
    return { mode: 'incremental', applied, bootstrapped: false };
  }

  if (existingRelationCount === 0) {
    await client.query(CREATE_SCHEMA_MIGRATIONS_SQL);
    for (const file of files) {
      await executeAndTrackFile(client, directory, file, applied, options.onApplied);
    }
    return { mode: 'fresh', applied, bootstrapped: false };
  }

  // Legacy non-empty DB without schema_migrations: fail closed unless full 0041 baseline matches.
  const manifest = options.baselineManifest ?? (await loadBaselineManifest(directory));
  await verifyBaseline(client, manifest);

  const baselineEntries = Array.isArray(manifest.files) ? manifest.files : [];
  for (const entry of baselineEntries) {
    if (!filesSet.has(entry.filename)) {
      throw createCodedError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `baseline migration "${entry.filename}" is missing from disk`,
        { filename: entry.filename },
      );
    }
    const { sha256 } = await readDiskSql(directory, entry.filename, 'baseline');
    if (sha256 !== entry.sha256) {
      throw createCodedError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `baseline checksum mismatch for "${entry.filename}" (expected ${entry.sha256}, got ${sha256})`,
        { filename: entry.filename, expectedSha256: entry.sha256, actualSha256: sha256 },
      );
    }
  }

  await client.query(CREATE_SCHEMA_MIGRATIONS_SQL);
  if (baselineEntries.length > 0) {
    await client.query(
      `INSERT INTO schema_migrations (filename, sha256)
       SELECT filename, sha256
       FROM unnest($1::text[], $2::text[]) AS t(filename, sha256)`,
      [baselineEntries.map((e) => e.filename), baselineEntries.map((e) => e.sha256)],
    );
  }

  const baselineSet = new Set(baselineEntries.map((entry) => entry.filename));
  for (const file of files) {
    if (baselineSet.has(file)) continue;
    await executeAndTrackFile(client, directory, file, applied, options.onApplied);
  }
  return { mode: 'bootstrapped', applied, bootstrapped: true };
}
