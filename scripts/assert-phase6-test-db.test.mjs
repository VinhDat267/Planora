import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  assertPhase6TestDb,
  verifyPhase6Server,
} from './assert-phase6-test-db.mjs';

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
