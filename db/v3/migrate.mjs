import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import pg from 'pg';
import { applyPending } from './migration-ledger.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required for v3 migrations');

const pool = new pg.Pool({ connectionString });
const client = await pool.connect();
try {
  await client.query('SELECT pg_advisory_lock($1)', [20260929]);
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock($1)', [20260929]);
  const { applied } = await applyPending(client, directory);
  await client.query('COMMIT');
  for (const file of applied) process.stdout.write(`Applied ${file}\n`);
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  throw error;
} finally {
  await client.query('SELECT pg_advisory_unlock($1)', [20260929]).catch(() => {});
  client.release();
  await pool.end();
}
