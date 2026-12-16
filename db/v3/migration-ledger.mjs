import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const MIGRATION_FILE_PATTERN = /^\d{4}_.*\.sql$/;
const BUNDLED_BASELINE_URL = new URL('./baseline-0041.json', import.meta.url);

function quoteIdent(name) {
  if (typeof name !== 'string' || name.trim().length === 0 || name.includes('\0')) {
    throw createCodedError(
      'MIGRATION_SCHEMA_UNRESOLVED',
      'schema identifier must be a non-empty string without NUL bytes',
    );
  }
  return `"${name.replaceAll('"', '""')}"`;
}

function buildCreateLedgerSql(qualifiedLedger) {
  return `
CREATE TABLE IF NOT EXISTS ${qualifiedLedger} (
  filename TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;
}

function createCodedError(code, message, extras = {}) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  Object.assign(error, extras);
  return error;
}

async function resolveTargetSchema(client, explicitSchema) {
  if (explicitSchema !== undefined) {
    if (
      typeof explicitSchema !== 'string' ||
      explicitSchema.trim().length === 0 ||
      explicitSchema.includes('\0')
    ) {
      throw createCodedError(
        'MIGRATION_SCHEMA_UNRESOLVED',
        'explicit schema option must be a non-empty string',
      );
    }
    const nsRes = await client.query(
      'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS schema_exists',
      [explicitSchema],
    );
    if (!nsRes.rows[0]?.schema_exists) {
      throw createCodedError(
        'MIGRATION_SCHEMA_UNRESOLVED',
        `target schema "${explicitSchema}" does not exist`,
        { schema: explicitSchema },
      );
    }
    return explicitSchema;
  }

  const res = await client.query('SELECT current_schema()::text AS schema_name');
  const schemaName = res.rows[0]?.schema_name;
  if (typeof schemaName !== 'string' || schemaName.trim().length === 0) {
    throw createCodedError(
      'MIGRATION_SCHEMA_UNRESOLVED',
      'current_schema() returned null or empty; ensure search_path resolves to an existing schema',
    );
  }
  return schemaName;
}

function resolveSpecSchema(specSchema, targetSchema) {
  if (!specSchema || specSchema === 'public') {
    return targetSchema;
  }
  return specSchema;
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
 * Verifies an untracked non-empty schema against the full 0041 landmark and constraint fingerprint.
 */
export async function verifyBaseline(client, baselineManifest, options = {}) {
  const manifest = baselineManifest ?? (await loadBaselineManifest());
  const targetSchema = await resolveTargetSchema(client, options?.schema);
  const mismatches = [];

  const landmarkTables = Array.isArray(manifest.landmarkTables) ? manifest.landmarkTables : [];
  if (landmarkTables.length > 0) {
    const tablesRes = await client.query(
      `SELECT c.relname::text AS relname
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1
         AND c.relkind IN ('r', 'p')
         AND c.relname::text = ANY($2::text[])`,
      [targetSchema, landmarkTables],
    );
    const presentTables = new Set(tablesRes.rows.map((row) => row.relname));
    for (const table of landmarkTables) {
      if (!presentTables.has(table)) {
        mismatches.push(`missing table ${targetSchema}.${table}`);
      }
    }
  }

  const landmarkColumns = Array.isArray(manifest.landmarkColumns) ? manifest.landmarkColumns : [];
  if (landmarkColumns.length > 0) {
    const resolvedColumns = landmarkColumns.map((entry) => ({
      ...entry,
      effectiveSchema: resolveSpecSchema(entry.schema, targetSchema),
    }));
    const columnSchemas = [...new Set(resolvedColumns.map((entry) => entry.effectiveSchema))];
    const columnTables = [...new Set(resolvedColumns.map((entry) => entry.table))];
    const colsRes = await client.query(
      `SELECT n.nspname::text AS schema_name,
              c.relname::text AS table_name,
              a.attname::text AS column_name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ANY($1::text[])
         AND c.relkind IN ('r', 'p')
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND c.relname::text = ANY($2::text[])`,
      [columnSchemas, columnTables],
    );
    const presentColumns = new Set(
      colsRes.rows.map((row) => `${row.schema_name}.${row.table_name}.${row.column_name}`),
    );
    for (const entry of resolvedColumns) {
      if (!presentColumns.has(`${entry.effectiveSchema}.${entry.table}.${entry.column}`)) {
        mismatches.push(`missing column ${entry.effectiveSchema}.${entry.table}.${entry.column}`);
      }
    }
  }

  const schedulesKindCheck = manifest.schedulesKindCheck;
  const schedEffectiveSchema = schedulesKindCheck
    ? resolveSpecSchema(schedulesKindCheck.schema, targetSchema)
    : null;
  const validatedConstraints = (
    Array.isArray(manifest.validatedConstraints) ? manifest.validatedConstraints : []
  ).map((spec) => ({
    ...spec,
    effectiveSchema: resolveSpecSchema(spec.schema, targetSchema),
  }));

  const constraintSchemas = [
    ...new Set([
      ...(schedEffectiveSchema ? [schedEffectiveSchema] : []),
      ...validatedConstraints.map((spec) => spec.effectiveSchema),
    ]),
  ];
  const constraintTables = [
    ...new Set([
      ...(schedulesKindCheck ? [schedulesKindCheck.table] : []),
      ...validatedConstraints.map((spec) => spec.table),
    ]),
  ];

  const constraintsByKey = new Map();
  if (constraintTables.length > 0 && constraintSchemas.length > 0) {
    const consRes = await client.query(
      `SELECT n.nspname::text AS schema_name,
              cls.relname::text AS table_name,
              c.conname::text AS constraint_name,
              c.convalidated AS convalidated,
              pg_get_constraintdef(c.oid) AS constraint_def
       FROM pg_constraint c
       JOIN pg_class cls ON cls.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = cls.relnamespace
       WHERE n.nspname = ANY($1::text[])
         AND c.contype = 'c'
         AND cls.relname::text = ANY($2::text[])`,
      [constraintSchemas, constraintTables],
    );
    for (const row of consRes.rows) {
      constraintsByKey.set(`${row.schema_name}.${row.table_name}.${row.constraint_name}`, row);
    }
  }

  if (schedulesKindCheck && schedEffectiveSchema) {
    const key = `${schedEffectiveSchema}.${schedulesKindCheck.table}.${schedulesKindCheck.constraint}`;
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
    const key = `${spec.effectiveSchema}.${spec.table}.${spec.constraint}`;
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

async function executeAndTrackFile(client, directory, filename, qualifiedLedger, applied, onApplied) {
  const { raw, sha256 } = await readDiskSql(directory, filename, 'pending');
  const sql = stripTopLevelTransactions(raw);
  await client.query(sql);
  await client.query(`INSERT INTO ${qualifiedLedger} (filename, sha256) VALUES ($1, $2)`, [
    filename,
    sha256,
  ]);
  applied.push(filename);
  onApplied?.(filename);
}

/**
 * Inspects schema_migrations / target schema relations and applies only unapplied migrations inside the caller's transaction.
 */
export async function applyPending(client, directory, options = {}) {
  const files = (await readdir(directory))
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort();
  const filesSet = new Set(files);

  const targetSchema = await resolveTargetSchema(client, options?.schema);
  const quotedSchema = quoteIdent(targetSchema);
  const qualifiedLedger = `${quotedSchema}.schema_migrations`;

  let prevSearchPath = null;
  if (options?.schema !== undefined) {
    const spRes = await client.query(`SELECT current_setting('search_path') AS search_path`);
    prevSearchPath = spRes.rows[0]?.search_path ?? null;
    await client.query("SELECT set_config('search_path', $1, false)", [quotedSchema]);
  }

  try {
    const stateRes = await client.query(
      `
      SELECT
        EXISTS (
          SELECT 1
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1
            AND c.relname = 'schema_migrations'
            AND c.relkind IN ('r', 'p')
        ) AS has_ledger,
        (
          SELECT count(*)::int
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1
            AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
            AND c.relname <> 'schema_migrations'
        ) AS existing_relation_count
      `,
      [targetSchema],
    );
    const { has_ledger: hasLedger, existing_relation_count: existingRelationCount } = stateRes.rows[0];
    const applied = [];

    if (hasLedger) {
      const trackedRes = await client.query(
        `SELECT filename, sha256 FROM ${qualifiedLedger} ORDER BY filename`,
      );
      if (trackedRes.rows.length > 0 || existingRelationCount === 0) {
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
          await executeAndTrackFile(client, directory, file, qualifiedLedger, applied, options?.onApplied);
        }
        return { mode: 'incremental', applied, bootstrapped: false };
      }
    } else if (existingRelationCount === 0) {
      await client.query(buildCreateLedgerSql(qualifiedLedger));
      for (const file of files) {
        await executeAndTrackFile(client, directory, file, qualifiedLedger, applied, options?.onApplied);
      }
      return { mode: 'fresh', applied, bootstrapped: false };
    }

    // Legacy non-empty DB without schema_migrations (or with an empty pre-created schema_migrations):
    // fail closed unless full 0041 baseline matches.
    const manifest = options?.baselineManifest ?? (await loadBaselineManifest(directory));
    await verifyBaseline(client, manifest, { schema: targetSchema });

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

    if (!hasLedger) {
      await client.query(buildCreateLedgerSql(qualifiedLedger));
    }
    if (baselineEntries.length > 0) {
      await client.query(
        `INSERT INTO ${qualifiedLedger} (filename, sha256)
         SELECT filename, sha256
         FROM unnest($1::text[], $2::text[]) AS t(filename, sha256)`,
        [baselineEntries.map((e) => e.filename), baselineEntries.map((e) => e.sha256)],
      );
    }

    const baselineSet = new Set(baselineEntries.map((entry) => entry.filename));
    for (const file of files) {
      if (baselineSet.has(file)) continue;
      await executeAndTrackFile(client, directory, file, qualifiedLedger, applied, options?.onApplied);
    }
    return { mode: 'bootstrapped', applied, bootstrapped: true };
  } finally {
    if (prevSearchPath !== null) {
      await client.query("SELECT set_config('search_path', $1, false)", [prevSearchPath]).catch(() => {});
    }
  }
}
