import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_PHASE6_DB_GUARD_CASES = Object.freeze([
  'accepts valid GitHub Actions CI PostgreSQL 16 test env',
  'rejects empty DATABASE_URL',
  'rejects malformed DATABASE_URL without leaking secret or raw URL',
  'rejects runtime database port 55533',
  'rejects non-127.0.0.1 host',
  'rejects wrong database user or database name',
  'rejects URL with query parameters, fragment, or PGHOST override',
  'rejects missing CI or GITHUB_ACTIONS runner markers',
  'fake runner records zero migration calls when guard rejects any invalid env',
  'verifyPhase6Server checks server_version_num for PostgreSQL 16 and always closes client',
  'CLI invocation via relative path fails closed without leaking credentials',
  'verifyPhase6Server closes client when connect fails partway',
  'rejects whitespace, control chars, percent-encoded user/host/db, extra PG overrides, and unexpected .env file',
  'verifyPhase6TapReport blocks empty, failing, skipped, todo, or incomplete TAP before migration',
  'resolvePhase6CompatMeta enforces factory ownership, post-6B native bugfixes, infra_drill, and expanded triggers',
]);

/**
 * Validates that a Node.js TAP report contains zero failures, zero skipped/todo
 * cases, and a passing `ok N - <name>` entry for every required Phase 6 DB guard test.
 *
 * @param {string} tap
 * @param {readonly string[]} [expectedCases]
 */
export function verifyPhase6TapReport(tap, expectedCases = REQUIRED_PHASE6_DB_GUARD_CASES) {
  if (typeof tap !== 'string' || tap.trim().length === 0) {
    throw new Error('Empty TAP report');
  }
  const normalized = tap.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  const planMatch = normalized.match(/^1\.\.(\d+)$/m);
  if (!planMatch || Number(planMatch[1]) < expectedCases.length) {
    throw new Error(
      `Invalid or empty TAP plan (expected at least ${expectedCases.length} tests)`,
    );
  }
  if (/^\s*not ok\b/m.test(normalized)) {
    throw new Error('TAP report contains failing test cases');
  }
  if (/^\s*(?:not )?ok\b[^\n]*#\s*(?:SKIP|TODO)\b/im.test(normalized)) {
    throw new Error('TAP report contains skipped or todo test cases');
  }
  if (/^#\s*(?:fail|cancelled|skipped|todo)\s+[1-9]\d*$/m.test(normalized)) {
    throw new Error(
      'TAP report summary indicates non-zero fail, cancelled, skipped, or todo tests',
    );
  }

  for (const name of expectedCases) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const okLine = new RegExp(`^ok \\d+ - ${escaped}$`, 'm');
    if (!okLine.test(normalized)) {
      throw new Error(`Missing required passing guard test in TAP report: ${name}`);
    }
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectExecution) {
  const tapPath = process.argv[2];
  if (!tapPath) {
    console.error('Usage: node scripts/verify-phase6-tap.mjs <tap-file>');
    process.exit(1);
  }
  try {
    const tap = readFileSync(tapPath, 'utf8');
    verifyPhase6TapReport(tap, REQUIRED_PHASE6_DB_GUARD_CASES);
    console.log(
      `Verified ${REQUIRED_PHASE6_DB_GUARD_CASES.length} required Phase 6 DB guard test cases in TAP report.`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
