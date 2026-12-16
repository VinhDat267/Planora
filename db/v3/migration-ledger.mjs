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

async function verifyLandmarkTablesAndColumns(client, manifest, targetSchema, mismatches) {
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

  const expectedColumns = new Map();
  if (manifest.tableColumns && typeof manifest.tableColumns === 'object' && !Array.isArray(manifest.tableColumns)) {
    for (const [table, columns] of Object.entries(manifest.tableColumns)) {
      if (!Array.isArray(columns)) continue;
      for (const column of columns) {
        const key = `${targetSchema}.${table}.${column}`;
        if (!expectedColumns.has(key)) {
          expectedColumns.set(key, { effectiveSchema: targetSchema, table, column });
        }
      }
    }
  }
  const landmarkColumns = Array.isArray(manifest.landmarkColumns) ? manifest.landmarkColumns : [];
  for (const entry of landmarkColumns) {
    const effectiveSchema = resolveSpecSchema(entry.schema, targetSchema);
    const key = `${effectiveSchema}.${entry.table}.${entry.column}`;
    if (!expectedColumns.has(key)) {
      expectedColumns.set(key, { effectiveSchema, table: entry.table, column: entry.column });
    }
  }

  if (expectedColumns.size > 0) {
    const resolvedColumns = [...expectedColumns.values()];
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
    for (const [key] of expectedColumns) {
      if (!presentColumns.has(key)) {
        mismatches.push(`missing column ${key}`);
      }
    }
  }
}

function normalizeLandmarkIndexes(rawIndexes) {
  if (Array.isArray(rawIndexes)) {
    return rawIndexes;
  }
  if (rawIndexes && typeof rawIndexes === 'object') {
    const entries = [];
    for (const [table, indexes] of Object.entries(rawIndexes)) {
      if (!Array.isArray(indexes)) continue;
      for (const index of indexes) {
        entries.push({ table, index });
      }
    }
    return entries;
  }
  return [];
}

async function verifyLandmarkIndexes(client, manifest, targetSchema, mismatches) {
  const entries = normalizeLandmarkIndexes(manifest.landmarkIndexes);
  if (entries.length === 0) return;

  const resolved = entries.map((entry) => ({
    ...entry,
    effectiveSchema: resolveSpecSchema(entry.schema, targetSchema),
  }));
  const schemas = [...new Set(resolved.map((entry) => entry.effectiveSchema))];
  const tables = [...new Set(resolved.map((entry) => entry.table))];
  const idxRes = await client.query(
    `SELECT n.nspname::text AS schema_name,
            tc.relname::text AS table_name,
            ic.relname::text AS index_name,
            i.indisunique AS is_unique,
            i.indnullsnotdistinct AS nulls_not_distinct,
            am.amname::text AS access_method,
            ARRAY(
              SELECT pg_get_indexdef(i.indexrelid, pos, true)
              FROM generate_series(1, i.indnkeyatts) AS pos
            ) AS key_expressions,
            pg_get_expr(i.indpred, i.indrelid) AS predicate
     FROM pg_index i
     JOIN pg_class ic ON ic.oid = i.indexrelid
     JOIN pg_class tc ON tc.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = tc.relnamespace
     JOIN pg_am am ON am.oid = ic.relam
     WHERE n.nspname = ANY($1::text[])
       AND ic.relnamespace = n.oid
       AND NOT i.indisprimary
       AND i.indisvalid
       AND i.indisready
       AND ic.relname::text !~ '_pkey$'
       AND tc.relname::text = ANY($2::text[])`,
    [schemas, tables],
  );
  const indexesByKey = new Map();
  for (const row of idxRes.rows) {
    indexesByKey.set(`${row.schema_name}.${row.table_name}.${row.index_name}`, row);
  }
  for (const entry of resolved) {
    const key = `${entry.effectiveSchema}.${entry.table}.${entry.index}`;
    const found = indexesByKey.get(key);
    if (!found) {
      mismatches.push(`missing index ${key}`);
      continue;
    }
    if (entry.unique !== undefined && Boolean(found.is_unique) !== entry.unique) {
      mismatches.push(
        `index ${key} unique mismatch (expected ${entry.unique}, got ${Boolean(found.is_unique)})`,
      );
    }
    if (
      entry.nullsNotDistinct !== undefined &&
      Boolean(found.nulls_not_distinct) !== entry.nullsNotDistinct
    ) {
      mismatches.push(
        `index ${key} nullsNotDistinct mismatch (expected ${entry.nullsNotDistinct}, got ${Boolean(found.nulls_not_distinct)})`,
      );
    }
    if (entry.accessMethod !== undefined && found.access_method !== entry.accessMethod) {
      mismatches.push(
        `index ${key} accessMethod mismatch (expected ${entry.accessMethod}, got ${found.access_method})`,
      );
    }
    if (Array.isArray(entry.keyExpressions)) {
      const expectedExprs = entry.keyExpressions.map((expr) => normalizeConstraintDef(expr));
      const actualExprs = Array.isArray(found.key_expressions)
        ? found.key_expressions.map((expr) => normalizeConstraintDef(expr))
        : [];
      const sameLength = expectedExprs.length === actualExprs.length;
      const allEqual = sameLength && expectedExprs.every((expr, idx) => expr === actualExprs[idx]);
      if (!allEqual) {
        mismatches.push(
          `index ${key} keyExpressions mismatch (expected [${expectedExprs.join(', ')}], got [${actualExprs.join(', ')}])`,
        );
      }
    }
    if (entry.predicate !== undefined) {
      const expectedPredicate =
        entry.predicate === null ? null : normalizeConstraintDef(entry.predicate);
      const actualPredicate =
        found.predicate === null || found.predicate === undefined
          ? null
          : normalizeConstraintDef(found.predicate);
      if (actualPredicate !== expectedPredicate) {
        mismatches.push(
          `index ${key} predicate mismatch (expected ${expectedPredicate ?? 'NULL'}, got ${actualPredicate ?? 'NULL'})`,
        );
      }
    }
  }
}

async function verifyLandmarkTriggers(client, manifest, targetSchema, mismatches) {
  const entries = Array.isArray(manifest.landmarkTriggers) ? manifest.landmarkTriggers : [];
  if (entries.length === 0) return;

  const resolved = entries.map((entry) => ({
    ...entry,
    effectiveSchema: resolveSpecSchema(entry.schema, targetSchema),
  }));
  const schemas = [...new Set(resolved.map((entry) => entry.effectiveSchema))];
  const tables = [...new Set(resolved.map((entry) => entry.table))];
  const trigRes = await client.query(
    `SELECT n.nspname::text AS schema_name,
            c.relname::text AS table_name,
            t.tgname::text AS trigger_name
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($1::text[])
       AND NOT t.tgisinternal
       AND c.relkind IN ('r', 'p')
       AND c.relname::text = ANY($2::text[])`,
    [schemas, tables],
  );
  const presentTriggers = new Set(
    trigRes.rows.map((row) => `${row.schema_name}.${row.table_name}.${row.trigger_name}`),
  );
  for (const entry of resolved) {
    const key = `${entry.effectiveSchema}.${entry.table}.${entry.trigger}`;
    if (!presentTriggers.has(key)) {
      mismatches.push(`missing trigger ${key}`);
    }
  }
}

async function verifyLandmarkFunctions(client, manifest, targetSchema, mismatches) {
  const entries = Array.isArray(manifest.landmarkFunctions) ? manifest.landmarkFunctions : [];
  if (entries.length === 0) return;

  const resolved = entries.map((entry) => ({
    ...entry,
    effectiveSchema: resolveSpecSchema(entry.schema, targetSchema),
  }));
  const schemas = [...new Set(resolved.map((entry) => entry.effectiveSchema))];
  const names = [...new Set(resolved.map((entry) => entry.name))];
  const fnRes = await client.query(
    `SELECT n.nspname::text AS schema_name,
            p.proname::text AS function_name,
            pg_get_function_identity_arguments(p.oid) AS identity_args
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = ANY($1::text[])
       AND p.proname::text = ANY($2::text[])`,
    [schemas, names],
  );
  const presentFunctions = new Set(
    fnRes.rows.map((row) => `${row.schema_name}.${row.function_name}(${row.identity_args})`),
  );
  for (const entry of resolved) {
    const key = `${entry.effectiveSchema}.${entry.name}(${entry.identityArgs ?? ''})`;
    if (!presentFunctions.has(key)) {
      mismatches.push(`missing function ${key}`);
    }
  }
}

function checkConstraintTokens(spec, constraintsByKey, mismatches) {
  const key = `${spec.effectiveSchema}.${spec.table}.${spec.constraint}`;
  const found = constraintsByKey.get(key);
  if (!found) {
    mismatches.push(`missing constraint ${key}`);
    return;
  }
  if (!found.convalidated) {
    mismatches.push(`unvalidated constraint ${key}`);
    return;
  }
  const normDef = normalizeConstraintDef(found.constraint_def);
  for (const token of spec.requiredTokens ?? []) {
    if (!normDef.includes(token)) {
      mismatches.push(`constraint ${key} missing required token ${token}`);
    }
  }
}

async function verifyBaselineConstraints(client, manifest, targetSchema, mismatches) {
  const schedulesKindCheck = manifest.schedulesKindCheck
    ? {
        ...manifest.schedulesKindCheck,
        effectiveSchema: resolveSpecSchema(manifest.schedulesKindCheck.schema, targetSchema),
      }
    : null;
  const requiredConstraints = (
    Array.isArray(manifest.requiredConstraints) ? manifest.requiredConstraints : []
  ).map((spec) => ({
    ...spec,
    effectiveSchema: resolveSpecSchema(spec.schema, targetSchema),
  }));
  const validatedConstraints = (
    Array.isArray(manifest.validatedConstraints) ? manifest.validatedConstraints : []
  ).map((spec) => ({
    ...spec,
    effectiveSchema: resolveSpecSchema(spec.schema, targetSchema),
  }));

  const constraintSchemas = [
    ...new Set([
      ...(schedulesKindCheck ? [schedulesKindCheck.effectiveSchema] : []),
      ...requiredConstraints.map((spec) => spec.effectiveSchema),
      ...validatedConstraints.map((spec) => spec.effectiveSchema),
    ]),
  ];
  const constraintTables = [
    ...new Set([
      ...(schedulesKindCheck ? [schedulesKindCheck.table] : []),
      ...requiredConstraints.map((spec) => spec.table),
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

  if (schedulesKindCheck) {
    checkConstraintTokens(schedulesKindCheck, constraintsByKey, mismatches);
  }
  for (const spec of requiredConstraints) {
    checkConstraintTokens(spec, constraintsByKey, mismatches);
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
}

/**
 * Verifies an untracked non-empty schema against the full 0041 landmark and constraint fingerprint.
 */
export async function verifyBaseline(client, baselineManifest, options = {}) {
  const manifest = baselineManifest ?? (await loadBaselineManifest());
  const targetSchema = await resolveTargetSchema(client, options?.schema);
  const mismatches = [];

  await verifyLandmarkTablesAndColumns(client, manifest, targetSchema, mismatches);
  await verifyLandmarkIndexes(client, manifest, targetSchema, mismatches);
  await verifyLandmarkTriggers(client, manifest, targetSchema, mismatches);
  await verifyLandmarkFunctions(client, manifest, targetSchema, mismatches);
  await verifyBaselineConstraints(client, manifest, targetSchema, mismatches);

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

async function verifyBaselineFilesOnDisk(directory, filesSet, baselineEntries) {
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
}

function rejectNonBaselineAtOrBeforeBaseline(files, baselineSet, latestBaseline) {
  if (latestBaseline === null) return;
  for (const file of files) {
    if (!baselineSet.has(file) && file <= latestBaseline) {
      throw createCodedError(
        'MIGRATION_OUT_OF_ORDER',
        `untracked non-baseline migration "${file}" sorts at or before baseline "${latestBaseline}"`,
        { filename: file, latestBaseline },
      );
    }
  }
}

/**
 * Inspects schema_migrations / target schema relations and applies only unapplied migrations inside the caller's transaction.
 */
export async function applyPending(client, directory, options = {}) {
  const files = (await readdir(directory))
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort();
  const filesSet = new Set(files);

  const manifest = options?.baselineManifest ?? (await loadBaselineManifest(directory));
  const baselineEntries = Array.isArray(manifest?.files) ? manifest.files : [];
  const baselineFilenames = baselineEntries.map((entry) => entry.filename).sort();
  const baselineSet = new Set(baselineFilenames);
  const latestBaseline =
    baselineFilenames.length > 0 ? baselineFilenames[baselineFilenames.length - 1] : null;

  const targetSchema = await resolveTargetSchema(client, options?.schema);
  const quotedSchema = quoteIdent(targetSchema);
  const qualifiedLedger = `${quotedSchema}.schema_migrations`;

  const spRes = await client.query(`SELECT current_setting('search_path') AS search_path`);
  const prevSearchPath = spRes.rows[0]?.search_path ?? null;
  await client.query("SELECT set_config('search_path', $1, false)", [quotedSchema]);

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

    const trackedRes = hasLedger
      ? await client.query(`SELECT filename, sha256 FROM ${qualifiedLedger}`)
      : { rows: [] };

    if (hasLedger && trackedRes.rows.length > 0) {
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

      const sortedTracked = [...trackedSet].sort();
      const latestTracked = sortedTracked[sortedTracked.length - 1];
      const pendingFiles = files.filter((file) => !trackedSet.has(file));
      for (const file of pendingFiles) {
        if (file < latestTracked) {
          throw createCodedError(
            'MIGRATION_OUT_OF_ORDER',
            `untracked migration "${file}" sorts before latest applied migration "${latestTracked}"`,
            { filename: file, latestTracked },
          );
        }
        if (latestBaseline !== null && !baselineSet.has(file) && file <= latestBaseline) {
          throw createCodedError(
            'MIGRATION_OUT_OF_ORDER',
            `non-baseline migration "${file}" sorts at or before baseline "${latestBaseline}"`,
            { filename: file, latestTracked, latestBaseline },
          );
        }
      }

      for (const file of pendingFiles) {
        await executeAndTrackFile(client, directory, file, qualifiedLedger, applied, options?.onApplied);
      }
      return { mode: 'incremental', applied, bootstrapped: false };
    }

    if (existingRelationCount === 0) {
      await verifyBaselineFilesOnDisk(directory, filesSet, baselineEntries);
      rejectNonBaselineAtOrBeforeBaseline(files, baselineSet, latestBaseline);
      if (!hasLedger) {
        await client.query(buildCreateLedgerSql(qualifiedLedger));
      }
      for (const file of files) {
        await executeAndTrackFile(client, directory, file, qualifiedLedger, applied, options?.onApplied);
      }
      return { mode: 'fresh', applied, bootstrapped: false };
    }

    // Legacy non-empty DB without schema_migrations (or with an empty pre-created schema_migrations):
    // fail closed unless full 0041 baseline matches.
    await verifyBaseline(client, manifest, { schema: targetSchema });
    await verifyBaselineFilesOnDisk(directory, filesSet, baselineEntries);
    rejectNonBaselineAtOrBeforeBaseline(files, baselineSet, latestBaseline);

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
