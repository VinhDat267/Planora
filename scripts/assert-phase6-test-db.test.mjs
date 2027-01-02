import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertPhase6TestDb,
  verifyPhase6Server,
} from './assert-phase6-test-db.mjs';
import {
  REQUIRED_PHASE6_DB_GUARD_CASES,
  verifyPhase6TapReport,
} from './verify-phase6-tap.mjs';
import { resolvePhase6CompatMeta } from './resolve-phase6-compat-meta.mjs';

const VALID_CI_ENV = Object.freeze({
  CI: 'true',
  GITHUB_ACTIONS: 'true',
  DATABASE_URL: 'postgresql://ati_v3:ati_v3_ci_only@127.0.0.1:5432/ati_v3',
});

test('accepts valid GitHub Actions CI PostgreSQL 16 test env', () => {
  assert.doesNotThrow(() => assertPhase6TestDb({ ...VALID_CI_ENV }));
});

test('rejects empty DATABASE_URL', () => {
  assert.throws(
    () => assertPhase6TestDb({ ...VALID_CI_ENV, DATABASE_URL: '' }),
    /DATABASE_URL/,
  );
  assert.throws(
    () => assertPhase6TestDb({ CI: 'true', GITHUB_ACTIONS: 'true' }),
    /DATABASE_URL/,
  );
});

test('rejects malformed DATABASE_URL without leaking secret or raw URL', () => {
  const secretToken = 'super-secret-db-pass-987654';
  const badUrl = `postgresql://ati_v3:${secretToken}@not a valid url`;
  assert.throws(
    () => assertPhase6TestDb({ ...VALID_CI_ENV, DATABASE_URL: badUrl }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(secretToken), 'Error message must never leak password');
      assert.ok(!err.message.includes(badUrl), 'Error message must never leak raw URL');
      return true;
    },
  );
});

test('rejects runtime database port 55533', () => {
  const secretToken = 'runtime-pass-xyz';
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        DATABASE_URL: `postgresql://ati_v3:${secretToken}@127.0.0.1:55533/ati_v3`,
      }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(secretToken));
      assert.match(err.message, /port|5432/i);
      return true;
    },
  );
});

test('rejects non-127.0.0.1 host', () => {
  for (const host of ['localhost', '10.0.0.5', 'db.prod.internal', '[::1]']) {
    assert.throws(
      () =>
        assertPhase6TestDb({
          ...VALID_CI_ENV,
          DATABASE_URL: `postgresql://ati_v3:ci_only@${host}:5432/ati_v3`,
        }),
      /host|127\.0\.0\.1/i,
    );
  }
});

test('rejects wrong database user or database name', () => {
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        DATABASE_URL: 'postgresql://postgres:ci_only@127.0.0.1:5432/ati_v3',
      }),
    /user/i,
  );
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        DATABASE_URL: 'postgresql://ati_v3:ci_only@127.0.0.1:5432/production_db',
      }),
    /database|path/i,
  );
});

test('rejects URL with query parameters, fragment, or PGHOST override', () => {
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        DATABASE_URL: 'postgresql://ati_v3:ci_only@127.0.0.1:5432/ati_v3?host=evil.internal',
      }),
    /query|parameter/i,
  );
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        DATABASE_URL: 'postgresql://ati_v3:ci_only@127.0.0.1:5432/ati_v3#frag',
      }),
    /fragment/i,
  );
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        DATABASE_URL: 'postgresql://ati_v3:ci_only@127.0.0.1:5432/ati_v3?',
      }),
    /query|parameter/i,
  );
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        PGHOST: 'evil.internal',
      }),
    /PGHOST|override/i,
  );
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        PGPORT: '55533',
      }),
    /PGPORT|override/i,
  );
});

test('rejects missing CI or GITHUB_ACTIONS runner markers', () => {
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        CI: 'false',
      }),
    /CI|GitHub Actions/i,
  );
  assert.throws(
    () =>
      assertPhase6TestDb({
        ...VALID_CI_ENV,
        GITHUB_ACTIONS: undefined,
      }),
    /CI|GitHub Actions/i,
  );
});

test('fake runner records zero migration calls when guard rejects any invalid env', async () => {
  const badEnvs = [
    { ...VALID_CI_ENV, DATABASE_URL: '' },
    { ...VALID_CI_ENV, DATABASE_URL: 'not-a-url' },
    { ...VALID_CI_ENV, DATABASE_URL: 'postgresql://ati_v3:pass@127.0.0.1:55533/ati_v3' },
    { ...VALID_CI_ENV, DATABASE_URL: 'postgresql://ati_v3:pass@prod.example:5432/ati_v3' },
    { ...VALID_CI_ENV, DATABASE_URL: 'postgresql://wrong:pass@127.0.0.1:5432/ati_v3' },
    { ...VALID_CI_ENV, DATABASE_URL: 'postgresql://ati_v3:pass@127.0.0.1:5432/other_db' },
    { ...VALID_CI_ENV, DATABASE_URL: 'postgresql://ati_v3:pass@127.0.0.1:5432/ati_v3?sslmode=disable' },
    { ...VALID_CI_ENV, PGHOST: '10.1.2.3' },
    { ...VALID_CI_ENV, CI: undefined },
    { ...VALID_CI_ENV, GITHUB_ACTIONS: undefined },
  ];

  let migrationCalls = 0;
  const runGuardedMigration = async (env) => {
    assertPhase6TestDb(env);
    migrationCalls += 1;
  };

  for (const badEnv of badEnvs) {
    await assert.rejects(() => runGuardedMigration(badEnv));
  }
  assert.equal(migrationCalls, 0);

  // Positive control: valid env invokes migration exactly once
  await runGuardedMigration({ ...VALID_CI_ENV });
  assert.equal(migrationCalls, 1);
});

test('verifyPhase6Server checks server_version_num for PostgreSQL 16 and always closes client', async () => {
  let closedCount = 0;
  const makeFakeClient = (versionNum, dbName = 'ati_v3', dbUser = 'ati_v3') => ({
    connect: async () => {},
    query: async () => ({
      rows: [{ server_version_num: String(versionNum), db_name: dbName, db_user: dbUser }],
    }),
    end: async () => {
      closedCount += 1;
    },
  });

  await verifyPhase6Server({ ...VALID_CI_ENV }, {
    createClient: () => makeFakeClient(160004),
  });
  assert.equal(closedCount, 1);

  await assert.rejects(
    () =>
      verifyPhase6Server({ ...VALID_CI_ENV }, {
        createClient: () => makeFakeClient(150008),
      }),
    /PostgreSQL 16/i,
  );
  assert.equal(closedCount, 2);

  // Invalid input must reject synchronously BEFORE creating any client
  let clientCreated = false;
  await assert.rejects(
    () =>
      verifyPhase6Server(
        { ...VALID_CI_ENV, DATABASE_URL: 'postgresql://ati_v3:pass@127.0.0.1:55533/ati_v3' },
        {
          createClient: () => {
            clientCreated = true;
            return makeFakeClient(160004);
          },
        },
      ),
  );
  assert.equal(clientCreated, false);
});

test('CLI invocation via relative path fails closed without leaking credentials', () => {
  const secretToken = 'cli-secret-token-778899';
  let failed = false;
  try {
    execFileSync(process.execPath, ['scripts/assert-phase6-test-db.mjs'], {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        DATABASE_URL: `postgresql://ati_v3:${secretToken}@127.0.0.1:55533/ati_v3`,
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (err) {
    failed = true;
    const output = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    assert.ok(err.status && err.status !== 0, 'CLI must exit non-zero on invalid DB target');
    assert.ok(!output.includes(secretToken), 'CLI output must never leak DATABASE_URL secret');
    assert.match(output, /55533|5432|port/i);
  }
  assert.equal(failed, true);
});

test('verifyPhase6Server closes client when connect fails partway', async () => {
  let closed = false;
  await assert.rejects(
    () =>
      verifyPhase6Server(
        { ...VALID_CI_ENV },
        {
          createClient: () => ({
            connect: async () => {
              throw new Error('ECONNREFUSED');
            },
            query: async () => ({ rows: [] }),
            end: async () => {
              closed = true;
            },
          }),
        },
      ),
    /ECONNREFUSED/,
  );
  assert.equal(closed, true);
});

test('rejects whitespace, control chars, percent-encoded user/host/db, extra PG overrides, and unexpected .env file', async () => {
  const badUrls = [
    ` ${VALID_CI_ENV.DATABASE_URL}`,
    `${VALID_CI_ENV.DATABASE_URL} `,
    `${VALID_CI_ENV.DATABASE_URL}\n`,
    `${VALID_CI_ENV.DATABASE_URL}\r`,
    'postgresql://ati_v3:ci\tpass@127.0.0.1:5432/ati_v3',
    'postgresql://ati_v3:ci\x00pass@127.0.0.1:5432/ati_v3',
    'postgresql://%61ti_v3:ati_v3_ci_only@127.0.0.1:5432/ati_v3',
    'postgresql://ati_v3:ati_v3_ci_only@127.0.0.1:5432/%61ti_v3',
    'postgresql://ati_v3:pass%40evil@127.0.0.1:5432/ati_v3',
    'postgresql://ati_v3:ati_v3_ci_only@0177.0.0.1:5432/ati_v3',
    'postgresql://ati_v3:ati_v3_ci_only@0x7f000001:5432/ati_v3',
    'postgresql://ati_v3:@127.0.0.1:5432/ati_v3',
    'postgresql://ati_v3@127.0.0.1:5432/ati_v3',
  ];

  for (const url of badUrls) {
    assert.throws(
      () => assertPhase6TestDb({ ...VALID_CI_ENV, DATABASE_URL: url }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes(url), 'Error message must never leak raw URL');
        return true;
      },
      `Expected URL to be rejected: ${JSON.stringify(url)}`,
    );
  }

  for (const varName of [
    'PGPASSWORD',
    'PGSSLNEGOTIATION',
    'PGREPLICATION',
    'PGSSLROOTCERT',
    'PGSSLCERT',
    'PGSSLKEY',
  ]) {
    assert.throws(
      () => assertPhase6TestDb({ ...VALID_CI_ENV, [varName]: 'override-val' }),
      new RegExp(`${varName}|override`, 'i'),
      `Expected ${varName} to be rejected`,
    );
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'phase6-db-guard-dotenv-'));
  try {
    writeFileSync(join(tmpDir, '.env'), 'DATABASE_URL=postgresql://prod:secret@10.0.0.1:5432/prod\n');

    assert.throws(
      () => assertPhase6TestDb({ ...VALID_CI_ENV }, { checkDotEnv: true, checkDirs: [tmpDir] }),
      /\.env/i,
    );

    // Programmatic default (checkDotEnv: false) stays green even when dev repo has a .env
    let closed = false;
    await verifyPhase6Server(
      { ...VALID_CI_ENV },
      {
        checkDirs: [tmpDir],
        createClient: () => ({
          connect: async () => {},
          query: async () => ({
            rows: [{ server_version_num: '160004', db_name: 'ati_v3', db_user: 'ati_v3' }],
          }),
          end: async () => {
            closed = true;
          },
        }),
      },
    );
    assert.equal(closed, true);

    // URL validation runs before .env check so port 55533 still reports the port violation
    assert.throws(
      () =>
        assertPhase6TestDb(
          { ...VALID_CI_ENV, DATABASE_URL: 'postgresql://ati_v3:pass@127.0.0.1:55533/ati_v3' },
          { checkDotEnv: true, checkDirs: [tmpDir] },
        ),
      /55533|5432|port/i,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verifyPhase6TapReport blocks empty, failing, skipped, todo, or incomplete TAP before migration', () => {
  const buildValidTap = (names) => [
    'TAP version 13',
    ...names.map((name, idx) => `ok ${idx + 1} - ${name}`),
    `1..${names.length}`,
    `# tests ${names.length}`,
    `# pass ${names.length}`,
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
  ].join('\n');

  const invalidTaps = [
    '',
    'TAP version 13\n1..0\n',
    buildValidTap(REQUIRED_PHASE6_DB_GUARD_CASES.slice(0, -1)),
    `${buildValidTap(REQUIRED_PHASE6_DB_GUARD_CASES)}\nnot ok 99 - extra failure\n`,
    buildValidTap(REQUIRED_PHASE6_DB_GUARD_CASES).replace('ok 1 - ', 'ok 1 - ') + '\nok 99 - skipped # SKIP\n',
    buildValidTap(REQUIRED_PHASE6_DB_GUARD_CASES) + '\nok 99 - todo case # TODO\n',
    buildValidTap(REQUIRED_PHASE6_DB_GUARD_CASES).replace('# fail 0', '# fail 1'),
  ];

  let migrations = 0;
  const runGuarded = (tap) => {
    verifyPhase6TapReport(tap);
    migrations += 1;
  };

  for (const tap of invalidTaps) {
    assert.throws(() => runGuarded(tap));
  }
  assert.equal(migrations, 0);

  runGuarded(buildValidTap(REQUIRED_PHASE6_DB_GUARD_CASES));
  assert.equal(migrations, 1);
});

test('resolvePhase6CompatMeta enforces factory ownership, post-6B native bugfixes, infra_drill, and expanded triggers', () => {
  const ownersTemplate = (nativeIds) => `
export const PHASE6_6A2_COMPAT_IDS = ['notion', 'sheets', 'calendar', 'slack', 'gmail'] as const;
export const EXPECTED_NATIVE_IDS: ReadonlySet<string> = new Set<string>([
  ${nativeIds.map((id) => `'${id}'`).join(', ')},
]);
`;

  const basePilots = ownersTemplate(['github', 'trello']);
  const withNotion = ownersTemplate(['github', 'trello', 'notion']);

  // 6A.1 (baseHasOwners: false) -> infra_drill slack,telegram
  assert.deepEqual(
    resolvePhase6CompatMeta({
      changedFiles: ['apps/chat-api/tests/helpers/phase6-compat.ts'],
      baseHasCompat: false,
      baseHasOwners: false,
      headOwnersContent: basePilots,
    }),
    { run: true, mode: 'infra_drill', ids: 'slack,telegram' },
  );

  // 6A.1 must reject modifying any native factory
  assert.throws(
    () =>
      resolvePhase6CompatMeta({
        changedFiles: ['apps/chat-api/src/services/plugins/native/notion.ts'],
        baseHasCompat: false,
        baseHasOwners: false,
        headOwnersContent: basePilots,
      }),
    /Phase 6A\.1|native factories/i,
  );

  // 6B+: modifying native/notion.ts while EXPECTED_NATIVE_IDS lacks 'notion' must fail closed
  assert.throws(
    () =>
      resolvePhase6CompatMeta({
        changedFiles: ['apps/chat-api/src/services/plugins/native/notion.ts'],
        baseHasCompat: true,
        baseHasOwners: true,
        baseOwnersContent: basePilots,
        headOwnersContent: basePilots,
      }),
    /EXPECTED_NATIVE_IDS/,
  );

  // Post-6B.01 bugfix PR: both base and head already own 'notion' (added = []), modifying native/notion.ts must pass and select 'notion'
  assert.deepEqual(
    resolvePhase6CompatMeta({
      changedFiles: ['apps/chat-api/src/services/plugins/native/notion.ts'],
      baseHasCompat: true,
      baseHasOwners: true,
      baseOwnersContent: withNotion,
      headOwnersContent: withNotion,
    }),
    { run: true, mode: 'two_sha', ids: 'notion' },
  );

  // Existing native OAuth helper modules map to their owning builtin ID; shared native helpers fall back to 6A.2 compat set
  assert.deepEqual(
    resolvePhase6CompatMeta({
      changedFiles: ['apps/chat-api/src/services/plugins/native/github-oauth.ts'],
      baseHasCompat: true,
      baseHasOwners: true,
      baseOwnersContent: basePilots,
      headOwnersContent: basePilots,
    }),
    { run: true, mode: 'two_sha', ids: 'github' },
  );
  assert.throws(
    () =>
      resolvePhase6CompatMeta({
        changedFiles: ['apps/chat-api/src/services/plugins/native/notion-oauth.ts'],
        baseHasCompat: true,
        baseHasOwners: true,
        baseOwnersContent: basePilots,
        headOwnersContent: basePilots,
      }),
    /EXPECTED_NATIVE_IDS/,
  );
  assert.deepEqual(
    resolvePhase6CompatMeta({
      changedFiles: ['apps/chat-api/src/services/plugins/native/oauth-http-adapter.ts'],
      baseHasCompat: true,
      baseHasOwners: true,
      baseOwnersContent: basePilots,
      headOwnersContent: basePilots,
    }),
    { run: true, mode: 'two_sha', ids: 'notion,sheets,calendar,slack,gmail' },
  );

  // Mixed PR touching both a core compatibility file and an already-native factory keeps full 6A.2 compat IDs + the factory
  const withTelegram = ownersTemplate(['github', 'trello', 'telegram']);
  assert.deepEqual(
    resolvePhase6CompatMeta({
      changedFiles: [
        'apps/chat-api/src/services/plugins/native/telegram.ts',
        'apps/chat-api/src/services/plugins/plan-binding.ts',
      ],
      baseHasCompat: true,
      baseHasOwners: true,
      baseOwnersContent: withTelegram,
      headOwnersContent: withTelegram,
    }),
    { run: true, mode: 'two_sha', ids: 'telegram,notion,sheets,calendar,slack,gmail' },
  );

  // Expanded triggers (server.ts, tool-schemas, planner, db/v3) -> 6A.2 compat IDs
  for (const file of [
    'apps/chat-api/src/server.ts',
    'packages/tool-schemas/src/types.ts',
    'packages/planner/src/planner.ts',
    'db/v3/0054_x.sql',
  ]) {
    assert.deepEqual(
      resolvePhase6CompatMeta({
        changedFiles: [file],
        baseHasCompat: true,
        baseHasOwners: true,
        baseOwnersContent: basePilots,
        headOwnersContent: basePilots,
      }),
      { run: true, mode: 'two_sha', ids: 'notion,sheets,calendar,slack,gmail' },
      `Expected expanded trigger match for ${file}`,
    );
  }

  // Unrelated docs PR -> skip
  const docsResult = resolvePhase6CompatMeta({
    changedFiles: ['README.md'],
    baseHasCompat: true,
    baseHasOwners: true,
    baseOwnersContent: basePilots,
    headOwnersContent: basePilots,
  });
  assert.equal(docsResult.run, false);
});
