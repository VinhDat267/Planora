import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALL_BUILTIN_IDS = Object.freeze([
  'github',
  'trello',
  'notion',
  'telegram',
  'sheets',
  'mysheets',
  'calendar',
  'mycalendar',
  'gmail',
  'jira',
  'myjira',
  'slack',
  'myslack',
]);

const PHASE6_TRIGGER_PATTERNS = Object.freeze([
  /^apps\/chat-api\/src\/server\.ts$/,
  /^apps\/chat-api\/src\/routes\/execution-routes\.ts$/,
  /^apps\/chat-api\/src\/services\/plugins\//,
  /^apps\/chat-api\/src\/services\/registered-services\.ts$/,
  /^apps\/chat-api\/src\/services\/adapter-factory\.ts$/,
  /^apps\/chat-api\/src\/services\/execution-service\.ts$/,
  /^apps\/chat-api\/src\/services\/chat-service\.ts$/,
  /^apps\/chat-api\/src\/services\/startup-reconciliation\.ts$/,
  /^apps\/chat-api\/src\/services\/transports\//,
  /^apps\/chat-api\/src\/db\/repositories\/plan-repo\.ts$/,
  /^apps\/chat-api\/src\/config\/gmail-tools-runtime\.ts$/,
  /^apps\/chat-api\/src\/services\/schedules\/(?:legacy-digest-|schedule-service\.ts$)/,
  /^apps\/chat-api\/tests\/helpers\/(?:phase6-|native-parity\.ts$)/,
  /^apps\/chat-api\/tests\/integration\/(?:native-|plugin-extension-contract\.test\.ts$|fixtures\/phase6\/)/,
  /^scripts\/(?:phase6-compat\.mjs$|assert-phase6-test-db|verify-phase6-tap\.mjs$|resolve-phase6-compat-meta\.mjs$|test-phase6-extension\.mjs$)/,
  /^packages\/(?:tool-schemas|tool-adapters|planner)\/src\//,
  /^db\/v3\//,
  /^\.github\/workflows\/v3-check\.yml$/,
]);

function parseExpectedNativeIds(content) {
  const m = content.match(/EXPECTED_NATIVE_IDS[\s\S]*?new Set(?:<[^>]+>)?\(\[([\s\S]*?)\]\)/);
  if (!m) return new Set();
  return new Set([...m[1].matchAll(/['"]([a-z][a-z0-9_-]*)['"]/g)].map((x) => x[1]));
}

function parse6A2CompatIds(content) {
  const m = content.match(/PHASE6_6A2_COMPAT_IDS\s*=\s*\[([\s\S]*?)\]/);
  if (!m) return [];
  return [...m[1].matchAll(/['"]([a-z][a-z0-9_-]*)['"]/g)].map((x) => x[1]);
}

function ensureActiveControlForJira(ids) {
  const unique = [...new Set(ids)];
  if (unique.length === 1 && unique[0] === 'jira') {
    return ['jira', 'slack'];
  }
  return unique;
}

/**
 * Pure Node.js metadata resolver for the `phase6-compat` GitHub Actions job
 * (runs BEFORE `npm ci`, so it must only import `node:*` built-ins).
 *
 * @param {{
 *   changedFiles: readonly string[];
 *   baseHasCompat: boolean;
 *   baseHasOwners: boolean;
 *   baseOwnersContent?: string;
 *   headOwnersContent: string;
 * }} input
 * @returns {{ run: false; reason: string } | { run: true; mode: 'infra_drill' | 'two_sha'; ids: string }}
 */
export function resolvePhase6CompatMeta(input) {
  const changedFiles = Array.isArray(input.changedFiles) ? input.changedFiles : [];
  const baseHasCompat = Boolean(input.baseHasCompat);
  const baseHasOwners = Boolean(input.baseHasOwners);
  const headOwnersContent = String(input.headOwnersContent ?? '');

  const isPhase6Pr = changedFiles.some((f) =>
    PHASE6_TRIGGER_PATTERNS.some((re) => re.test(f)),
  );
  if (!isPhase6Pr) {
    return {
      run: false,
      reason: 'No Phase 6 / plugin compatibility paths modified',
    };
  }

  const headIds = parseExpectedNativeIds(headOwnersContent);
  const compat6A2Ids = parse6A2CompatIds(headOwnersContent);
  const effectiveCompat6A2Ids =
    compat6A2Ids.length > 0 ? [...compat6A2Ids] : ['notion', 'sheets', 'calendar', 'slack', 'gmail'];

  const builtinIdsByLongestFirst = [...ALL_BUILTIN_IDS].sort((a, b) => b.length - a.length);
  const changedFactorySet = new Set();
  const changedNativeStems = [];
  let hasSharedNativeHelper = false;
  for (const file of changedFiles) {
    const stem = file.match(/^apps\/chat-api\/src\/services\/plugins\/native\/([a-z0-9_-]+)\.ts$/)?.[1];
    if (!stem) continue;
    changedNativeStems.push(stem);
    const matchedBuiltin = builtinIdsByLongestFirst.find(
      (id) => stem === id || stem.startsWith(`${id}-`),
    );
    if (matchedBuiltin) {
      changedFactorySet.add(matchedBuiltin);
    } else {
      hasSharedNativeHelper = true;
    }
  }
  const changedFactories = [...changedFactorySet].sort();

  let added = [];
  if (baseHasOwners) {
    const baseIds = parseExpectedNativeIds(String(input.baseOwnersContent ?? ''));
    added = [...headIds].filter((id) => !baseIds.has(id)).sort();

    const unownedFactories = changedFactories.filter((id) => !headIds.has(id));
    if (unownedFactories.length > 0) {
      throw new Error(
        `Native factory changed without EXPECTED_NATIVE_IDS update: ${unownedFactories.join(', ')}`,
      );
    }
  } else if (changedNativeStems.length > 0) {
    throw new Error(
      `Phase 6A.1 must not modify native factories: ${[...new Set(changedNativeStems)].sort().join(', ')}`,
    );
  }

  const hasNonFactoryTrigger = changedFiles.some(
    (f) =>
      !/^apps\/chat-api\/src\/services\/plugins\/native\//.test(f) &&
      f !== 'apps/chat-api/tests/helpers/phase6-owners.ts' &&
      PHASE6_TRIGGER_PATTERNS.some((re) => re.test(f)),
  );

  const mode = baseHasCompat ? 'two_sha' : 'infra_drill';
  let ids = [];

  if (added.length > 0) {
    const extraFactories = changedFactories.filter(
      (id) => id !== 'github' && id !== 'trello' && !added.includes(id),
    );
    ids = ensureActiveControlForJira([...added, ...extraFactories]);
  } else if (!baseHasOwners) {
    // 6A.1 infrastructure drill: one shared-org ID (slack) + one personal ID (telegram)
    ids = ['slack', 'telegram'];
  } else if (changedFiles.some((f) => f.includes('plugin-extension-contract'))) {
    // 6C: exercise all 13 built-in IDs
    ids = [...ALL_BUILTIN_IDS];
  } else if (changedFactories.length > 0) {
    // Post-6B bugfix PR touching an already-migrated native factory; preserve full 6A.2 compat set if core files also changed
    ids =
      hasSharedNativeHelper || hasNonFactoryTrigger
        ? [...new Set([...changedFactories, ...effectiveCompat6A2Ids])]
        : ensureActiveControlForJira(changedFactories);
  } else {
    // 6A.2 compatibility PR (or core plugin/execution compatibility change)
    ids = effectiveCompat6A2Ids;
  }

  if (ids.length === 0) {
    throw new Error('Resolved empty PHASE6_IDS; failing closed.');
  }

  return { run: true, mode, ids: ids.join(',') };
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectExecution) {
  const [candidateDir, baseSha, headSha, baseHasCompatFlag, baseHasOwnersFlag] =
    process.argv.slice(2);
  if (!candidateDir || !baseSha || !headSha) {
    console.error(
      'Usage: node scripts/resolve-phase6-compat-meta.mjs <candidateDir> <baseSha> <headSha> <baseHasCompat> <baseHasOwners>',
    );
    process.exit(1);
  }
  try {
    const baseHasCompat = baseHasCompatFlag === '1';
    const baseHasOwners = baseHasOwnersFlag === '1';
    const changedFiles = execFileSync(
      'git',
      ['-C', candidateDir, 'diff', '--name-only', `${baseSha}...${headSha}`],
      { encoding: 'utf8' },
    )
      .split(/\r?\n/)
      .filter(Boolean);

    const headOwnersPath = join(
      candidateDir,
      'apps/chat-api/tests/helpers/phase6-owners.ts',
    );
    if (!existsSync(headOwnersPath)) {
      throw new Error('Missing candidate phase6-owners.ts');
    }
    const headOwnersContent = readFileSync(headOwnersPath, 'utf8');
    const baseOwnersContent = baseHasOwners
      ? execFileSync(
          'git',
          ['-C', candidateDir, 'show', `${baseSha}:apps/chat-api/tests/helpers/phase6-owners.ts`],
          { encoding: 'utf8' },
        )
      : undefined;

    const meta = resolvePhase6CompatMeta({
      changedFiles,
      baseHasCompat,
      baseHasOwners,
      baseOwnersContent,
      headOwnersContent,
    });
    console.log(JSON.stringify(meta));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
