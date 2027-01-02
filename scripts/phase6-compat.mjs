import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertPhase6TestDb, verifyPhase6Server } from './assert-phase6-test-db.mjs';

const SAFE_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SAFE_SHA_RE = /^[0-9a-f]{40}$/i;

function verifyCheckoutSha(dir, expectedSha, label) {
  if (!dir) {
    throw new Error(`Missing ${label} checkout directory`);
  }
  if (!SAFE_SHA_RE.test(expectedSha ?? '')) {
    throw new Error(`Invalid ${label} SHA '${String(expectedSha)}'`);
  }
  const actual = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  if (actual.toLowerCase() !== expectedSha.toLowerCase()) {
    throw new Error(
      `${label} SHA mismatch: expected ${expectedSha}, actual git rev-parse HEAD=${actual}`,
    );
  }
  return actual;
}

function parseIds(rawIds) {
  if (typeof rawIds !== 'string' || rawIds.trim().length === 0) {
    throw new Error('PHASE6_IDS must be a non-empty comma-separated list of service IDs');
  }
  const ids = rawIds
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    throw new Error('PHASE6_IDS resolved to an empty list; refusing to skip compatibility checks');
  }
  for (const id of ids) {
    if (!SAFE_ID_RE.test(id)) {
      throw new Error(`Invalid service ID in PHASE6_IDS: '${id}'`);
    }
  }
  return [...new Set(ids)];
}

async function startLoopbackFixtureServer() {
  const countsByKey = new Map();
  const countsByPlan = new Map();
  const countsByScenarioService = new Map();
  let unattributedDispatches = 0;
  let seq = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/dispatch') {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid json' }));
          return;
        }
        const scenario = String(body.scenario ?? 'unknown');
        const serviceId = String(body.serviceId ?? 'unknown');
        const planId = String(body.planId ?? 'unknown');
        const stepId = String(body.stepId ?? 'unknown');
        if (!planId || planId === 'direct' || planId === 'unknown') {
          unattributedDispatches += 1;
        }
        const fullKey = `${scenario}:${serviceId}:${planId}:${stepId}`;
        const ssKey = `${scenario}:${serviceId}`;
        countsByKey.set(fullKey, (countsByKey.get(fullKey) ?? 0) + 1);
        countsByPlan.set(planId, (countsByPlan.get(planId) ?? 0) + 1);
        countsByScenarioService.set(ssKey, (countsByScenarioService.get(ssKey) ?? 0) + 1);
        const dispatchId = `compat-dispatch-${++seq}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, dispatchId }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });

  const addr = server.address();
  if (!addr || typeof addr !== 'object') {
    throw new Error('Failed to bind phase6-compat loopback fixture server');
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    countForPlan(planId) {
      return countsByPlan.get(planId) ?? 0;
    },
    countForScenario(scenario, serviceId) {
      return countsByScenarioService.get(`${scenario}:${serviceId}`) ?? 0;
    },
    getUnattributedCount() {
      return unattributedDispatches;
    },
    snapshotCounts() {
      return Object.fromEntries(countsByKey.entries());
    },
    async close() {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function runCompatChild(checkoutDir, action, serviceId, schema, payload, env) {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'apps/chat-api/tests/helpers/phase6-compat.ts', action, serviceId, schema],
      {
        cwd: checkoutDir,
        env: {
          ...env,
          NO_COLOR: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (d) => stdoutChunks.push(d));
    child.stderr.on('data', (d) => stderrChunks.push(d));
    child.on('error', rejectChild);
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        rejectChild(
          new Error(
            `Child [${action} ${serviceId} ${schema}] in ${checkoutDir} exited ${code}: ${stderr || stdout}`,
          ),
        );
        return;
      }
      const lines = stdout.split(/\r?\n/).filter(Boolean);
      const lastLine = lines[lines.length - 1] ?? '';
      try {
        resolveChild(JSON.parse(lastLine));
      } catch {
        rejectChild(
          new Error(`Child [${action} ${serviceId} ${schema}] emitted non-JSON output: ${lastLine}`),
        );
      }
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

async function withSchema(adminPool, prefix, serviceId, work) {
  const suffix = randomBytes(4).toString('hex');
  const schema = `phase6_compat_${prefix}_${serviceId.replaceAll('-', '_')}_${suffix}`;
  if (!/^phase6_compat_[a-z0-9_]{1,48}$/.test(schema)) {
    throw new Error(`Generated invalid schema name '${schema}'`);
  }
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  try {
    return await work(schema);
  } finally {
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  }
}

export async function runPhase6Compat(env = process.env) {
  assertPhase6TestDb(env);
  await verifyPhase6Server(env);

  if (typeof env.PHASE6_BASE_DIR !== 'string' || env.PHASE6_BASE_DIR.trim().length === 0) {
    throw new Error('Missing PHASE6_BASE_DIR environment variable');
  }
  if (typeof env.PHASE6_HEAD_DIR !== 'string' || env.PHASE6_HEAD_DIR.trim().length === 0) {
    throw new Error('Missing PHASE6_HEAD_DIR environment variable');
  }
  const baseDir = resolve(env.PHASE6_BASE_DIR);
  const headDir = resolve(env.PHASE6_HEAD_DIR);
  const baseSha = verifyCheckoutSha(baseDir, env.PHASE6_BASE_SHA, 'PHASE6_BASE');
  const headSha = verifyCheckoutSha(headDir, env.PHASE6_HEAD_SHA, 'PHASE6_HEAD');
  const mode = env.PHASE6_COMPAT_MODE === 'infra_drill' ? 'infra_drill' : 'two_sha';
  const ids = parseIds(env.PHASE6_IDS);

  if (mode === 'two_sha' && baseSha.toLowerCase() === headSha.toLowerCase()) {
    throw new Error('two_sha mode requires distinct PHASE6_BASE_SHA and PHASE6_HEAD_SHA');
  }

  const assertR1R2Invariants = (scenario, serviceId, seeded, verified, restarted) => {
    const scenarioWrites = fixture.countForScenario(scenario, serviceId);
    if (scenarioWrites !== 0) {
      throw new Error(
        `${scenario} unexpected provider writes for ${serviceId}: total=${scenarioWrites}`,
      );
    }
    if (seeded.lockedService) {
      if (verified.a4Labels.locked !== 'blocked') {
        throw new Error(
          `${scenario} locked service ${serviceId} expected A4 label 'blocked', got '${verified.a4Labels.locked}'`,
        );
      }
      return;
    }
    if (verified.a4Labels.completedPlan !== 'resumed') {
      throw new Error(
        `${scenario} completedPlan for ${serviceId} expected 'resumed', got '${verified.a4Labels.completedPlan}'`,
      );
    }
    if (verified.a4Labels.unknownPlan !== 'reconcile_only') {
      throw new Error(
        `${scenario} unknownPlan for ${serviceId} expected 'reconcile_only', got '${verified.a4Labels.unknownPlan}'`,
      );
    }
    const allowedPendingLabels =
      mode === 'infra_drill' ? ['resumed'] : ['resumed', 'repreview_required'];
    if (!allowedPendingLabels.includes(verified.a4Labels.pendingPlan)) {
      throw new Error(
        `${scenario} pendingPlan for ${serviceId} expected one of [${allowedPendingLabels.join(', ')}], got '${verified.a4Labels.pendingPlan}'`,
      );
    }
    if (seeded.state.mixedPlan && !allowedPendingLabels.includes(verified.a4Labels.mixedPlan)) {
      throw new Error(
        `${scenario} mixedPlan for ${serviceId} expected one of [${allowedPendingLabels.join(', ')}], got '${verified.a4Labels.mixedPlan}'`,
      );
    }
    if (seeded.state.scheduleRunId) {
      if (verified.scheduleRunStatus !== 'needs_attention' || restarted.scheduleRunStatus !== 'needs_attention') {
        throw new Error(
          `${scenario} scheduleRunStatus for ${serviceId} drifted: verify=${verified.scheduleRunStatus}, restart=${restarted.scheduleRunStatus}`,
        );
      }
    }
  };

  const adminPool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 5000,
  });
  const fixture = await startLoopbackFixtureServer();
  const reports = [];

  try {
    for (const serviceId of ids) {
      // R1: base seed -> candidate verify -> candidate restart
      const r1Report = await withSchema(adminPool, 'r1', serviceId, async (schema) => {
        const seeded = await runCompatChild(
          baseDir,
          'seed',
          serviceId,
          schema,
          { scenario: 'R1', mode, fixtureUrl: fixture.url },
          env,
        );
        const verified = await runCompatChild(
          headDir,
          'verify',
          serviceId,
          schema,
          { scenario: 'R1', mode, fixtureUrl: fixture.url, state: seeded.state },
          env,
        );
        const restarted = await runCompatChild(
          headDir,
          'restart',
          serviceId,
          schema,
          { scenario: 'R1', mode, fixtureUrl: fixture.url, state: seeded.state },
          env,
        );
        assertR1R2Invariants('R1', serviceId, seeded, verified, restarted);
        return {
          scenario: 'R1',
          serviceId,
          mode,
          baseSha,
          headSha,
          lockedService: seeded.lockedService,
          beforeStatus: seeded.planStatuses,
          afterStatus: restarted.planStatuses,
          a4Labels: verified.a4Labels,
          writeCount: fixture.countForScenario('R1', serviceId),
        };
      });
      reports.push(r1Report);

      // R2: candidate seed -> base verify -> base restart
      const r2Report = await withSchema(adminPool, 'r2', serviceId, async (schema) => {
        const seeded = await runCompatChild(
          headDir,
          'seed',
          serviceId,
          schema,
          { scenario: 'R2', mode, fixtureUrl: fixture.url },
          env,
        );
        const verified = await runCompatChild(
          baseDir,
          'verify',
          serviceId,
          schema,
          { scenario: 'R2', mode, fixtureUrl: fixture.url, state: seeded.state },
          env,
        );
        const restarted = await runCompatChild(
          baseDir,
          'restart',
          serviceId,
          schema,
          { scenario: 'R2', mode, fixtureUrl: fixture.url, state: seeded.state },
          env,
        );
        assertR1R2Invariants('R2', serviceId, seeded, verified, restarted);
        return {
          scenario: 'R2',
          serviceId,
          mode,
          baseSha,
          headSha,
          lockedService: seeded.lockedService,
          beforeStatus: seeded.planStatuses,
          afterStatus: restarted.planStatuses,
          a4Labels: verified.a4Labels,
          writeCount: fixture.countForScenario('R2', serviceId),
        };
      });
      reports.push(r2Report);

      // R3 positive control (separate schema): base approves & executes equivalent pending plan exactly once
      if (!r1Report.lockedService) {
        const r3ControlReport = await withSchema(adminPool, 'r3c', serviceId, async (schema) => {
          const seeded = await runCompatChild(
            baseDir,
            'seed',
            serviceId,
            schema,
            { scenario: 'R3_CONTROL', mode, fixtureUrl: fixture.url },
            env,
          );
          const approved = await runCompatChild(
            baseDir,
            'reapprove',
            serviceId,
            schema,
            { scenario: 'R3_CONTROL', mode, fixtureUrl: fixture.url, state: seeded.state },
            env,
          );
          const writes = fixture.countForPlan(seeded.state.r3Plan.id);
          const scenarioWrites = fixture.countForScenario('R3_CONTROL', serviceId);
          if (
            !approved.approvalResult?.success ||
            approved.planStatuses.r3Plan !== 'completed' ||
            writes !== 1 ||
            scenarioWrites !== 1
          ) {
            throw new Error(
              `R3 positive control failed for ${serviceId}: approval=${JSON.stringify(approved.approvalResult)}, status=${approved.planStatuses.r3Plan}, writes=${writes}, scenarioWrites=${scenarioWrites}`,
            );
          }
          return {
            scenario: 'R3_CONTROL',
            serviceId,
            mode,
            baseSha,
            headSha,
            beforeStatus: seeded.planStatuses,
            afterStatus: approved.planStatuses,
            approvalResult: approved.approvalResult,
            writeCount: writes,
            a4Labels: approved.a4Labels,
          };
        });
        reports.push(r3ControlReport);

        // R3 rollback durability: base seed -> candidate supersede -> base reapprove same ID+hash -> 409, superseded, 0 writes
        const r3Report = await withSchema(adminPool, 'r3', serviceId, async (schema) => {
          const seeded = await runCompatChild(
            baseDir,
            'seed',
            serviceId,
            schema,
            { scenario: 'R3', mode, fixtureUrl: fixture.url },
            env,
          );
          const verified = await runCompatChild(
            headDir,
            'verify',
            serviceId,
            schema,
            { scenario: 'R3', mode, fixtureUrl: fixture.url, state: seeded.state },
            env,
          );
          if (verified.planStatuses.r3Plan !== 'superseded') {
            throw new Error(
              `R3 candidate did not persist 'superseded' for ${serviceId}: got '${verified.planStatuses.r3Plan}'`,
            );
          }
          const reapproved = await runCompatChild(
            baseDir,
            'reapprove',
            serviceId,
            schema,
            { scenario: 'R3', mode, fixtureUrl: fixture.url, state: seeded.state },
            env,
          );
          const r3Writes = fixture.countForPlan(seeded.state.r3Plan.id);
          const ackWrites = fixture.countForPlan(seeded.state.r3LostAckPlan.id);
          const scenarioWrites = fixture.countForScenario('R3', serviceId);

          if (
            reapproved.approvalResult?.success !== false ||
            reapproved.approvalResult?.status !== 409 ||
            reapproved.planStatuses.r3Plan !== 'superseded' ||
            r3Writes !== 0 ||
            scenarioWrites !== 1
          ) {
            throw new Error(
              `R3 rollback guard FAILED for ${serviceId}: approval=${JSON.stringify(reapproved.approvalResult)}, status=${reapproved.planStatuses.r3Plan}, writes=${r3Writes}, scenarioWrites=${scenarioWrites}`,
            );
          }
          if (
            reapproved.lostAckApprovalResult?.success !== false ||
            reapproved.planStatuses.r3LostAckPlan !== 'reconciliation_required' ||
            ackWrites !== 1
          ) {
            throw new Error(
              `R3 lost-ACK rollback guard FAILED for ${serviceId}: status=${reapproved.planStatuses.r3LostAckPlan}, writes=${ackWrites}`,
            );
          }

          return {
            scenario: 'R3',
            serviceId,
            mode,
            baseSha,
            headSha,
            beforeStatus: seeded.planStatuses,
            afterStatus: reapproved.planStatuses,
            approvalResult: reapproved.approvalResult,
            writeCount: r3Writes,
            lostAckWriteCount: ackWrites,
            a4Labels: reapproved.a4Labels,
          };
        });
        reports.push(r3Report);
      } else {
        reports.push({
          scenario: 'R3',
          serviceId,
          mode,
          baseSha,
          headSha,
          lockedService: true,
          note: 'Locked service in live mode verified with 0 tools; R3 executed on active service IDs',
        });
      }
    }

    if (fixture.getUnattributedCount() !== 0) {
      throw new Error(
        `Unattributed ('direct') fixture dispatches detected: count=${fixture.getUnattributedCount()}`,
      );
    }
  } finally {
    await fixture.close().catch(() => {});
    await adminPool.end().catch(() => {});
  }

  console.log(JSON.stringify({ ok: true, mode, baseSha, headSha, ids, reports }, null, 2));
  return reports;
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectExecution) {
  runPhase6Compat(process.env).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[phase6-compat] FAILED: ${msg}`);
    process.exit(1);
  });
}
