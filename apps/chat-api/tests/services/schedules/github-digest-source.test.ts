import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  GITHUB_SERVICE,
  type GenericDigestSourceEntry,
  type ServicePlugin,
} from '@wap/tool-schemas';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../../helpers/jira-test-db.js';
import { GitHubTeamRepo } from '../../../src/db/repositories/github-team-repo.js';
import { createGitHubPlugin } from '../../../src/services/plugins/native/github.js';
import {
  createGenericDigestBindingResolver,
} from '../../../src/services/schedules/generic-digest-binding-resolver.js';
import {
  createGitHubDigestSource,
  createGitHubSourceParamsResolver,
  normalizeGitHubDigestParams,
  readGitHubDigestSections,
  validateGitHubDigestParams,
} from '../../../src/services/schedules/github-digest-source.js';
import { buildGenericDigestCandidate } from '../../../src/services/schedules/generic-digest-candidate.js';
import { createGenericDigestRunner } from '../../../src/services/schedules/generic-digest-runner.js';
import { createVerifyNativeDigestScopeInTx } from '../../../src/services/schedules/native-digest-scope.js';

describe('Phase 5.3c D3.1: GitHub digest source params, verify & in-TX scope locking', () => {
  let ctx: IsolatedTestContext;

  beforeAll(async () => {
    ctx = await createIsolatedTestSchema({ maxConnections: 6 });
    await ctx.runAllMigrations();
  });

  afterAll(async () => {
    await ctx?.cleanup();
  });

  async function checkSelection(
    repos: string[],
    request: string,
    expected: string[] | null,
    expectedStaleDays = 2,
  ) {
    const credentialId = randomUUID();
    const resolver = createGitHubSourceParamsResolver({
      githubConnection: async () => ({ status: 'connected', connection: { credentialId, repos } }),
    });
    const result = await resolver({
      userId: randomUUID(),
      workspaceMode: 'personal',
      workspaceId: null,
      plugin: createGitHubPlugin({ enableDigestSource: true }),
      binding: { pluginId: GITHUB_SERVICE.id, bindingKey: 'native:github', credentialId, identityVersion: 1 },
      purpose: 'select',
      services: ['github', 'telegram'],
      request,
    });
    if (expected === null) {
      expect(result, JSON.stringify({ request, scope: repos })).toMatchObject({
        ok: false,
        reason: expect.any(String),
      });
    } else {
      expect(result, JSON.stringify({ request, scope: repos })).toEqual({
        ok: true,
        params: { repos: expected, staleDays: expectedStaleDays },
      });
    }
  }

  it('resolves GUI before checking scope and never substitutes a sole unrelated repository', async () => {
    const single = 'Summarize GitHub repo GUI then send to Telegram';
    await checkSelection(['acme/secret'], single, null);
    await checkSelection(['acme/gui', 'acme/secret'], single, ['acme/gui']);
    await checkSelection(['acme/gui', 'other/gui'], single, null);

    const list = 'Summarize GitHub repos web, GUI, and mobile then send to Telegram';
    const repos = ['acme/web', 'acme/gui', 'acme/mobile'];
    await checkSelection(repos, list, ['acme/gui', 'acme/mobile', 'acme/web']);
    await checkSelection(['acme/web', 'acme/mobile'], list, null);
    await checkSelection(['acme/web', 'acme/gui'], list, null);
    await checkSelection(repos, 'Tom tat repo web, gui qua Telegram', ['acme/web']);
  });
  it('keeps the same repository scope for unaccented group delivery with or without a gui repository', async () => {
    for (const scope of [['acme/web'], ['acme/gui', 'acme/web']]) {
      for (const delivery of [
        'gui vao nhom Telegram',
        'gui qua nhom Telegram',
        'gui tren Telegram',
        'gui vào nhóm Telegram',
      ]) {
        await checkSelection(scope, `Tom tat GitHub repo web, ${delivery}`, ['acme/web']);
      }
      await checkSelection(scope, 'Tom tat GitHub repo web, gui vao nhom', null);
    }
    await checkSelection(['acme/secret'], 'Tom tat GitHub repo web, gui vao nhom Telegram', null);
    await checkSelection(['acme/web', 'acme/gui'], 'Tom tat GitHub repo web, GUI gui vao nhom Telegram', [
      'acme/gui',
      'acme/web',
    ]);
  });

  it('resolves a list before GitHub in full, including comma plus conjunction', async () => {
    const repos = ['acme/api', 'acme/mobile', 'acme/web'];
    for (const separator of [' and ', ', and ', ' và ', ', và ', ' & ', ', & ']) {
      const request = `Summarize web, api${separator}mobile on GitHub then send to Telegram`;
      await checkSelection(repos, request, repos);
      await checkSelection(['acme/mobile'], request, null);
      await checkSelection([...repos, 'other/api'], request, null);
    }
    for (const list of ['web, api, and acme/mobile', 'web, acme/api, and mobile', 'acme/web, api, and mobile']) {
      const request = `Summarize ${list} on GitHub then send to Telegram`;
      await checkSelection(repos, request, repos);
      await checkSelection(['acme/api', 'acme/mobile'], request, null);
    }
    await checkSelection(
      [...repos, 'acme/ops', 'acme/db', 'acme/auth'],
      'Summarize web, mobile, api, ops, db, and auth on GitHub then send to Telegram',
      null,
    );
  });

  it('does not infer GUI from a generic request with a scheduled delivery', async () => {
    const repos = ['acme/gui', 'acme/web'];
    for (const when of ['vao 8h', 'vào 8h', 'vao luc 8h moi sang', 'vao 08:00']) {
      const generic = `Tom tat cac repo GitHub gui ${when} qua Telegram`;
      await checkSelection(repos, generic, null);
      await checkSelection(['acme/web'], generic, ['acme/web']);
      await checkSelection(repos, `Tóm tắt repo web và gui ${when} qua Telegram`, null);
      await checkSelection(repos, `Tóm tắt repo web và GUI ${when} rồi gửi Telegram`, repos);
    }
    await checkSelection(repos, 'Tóm tắt các repo GitHub gui vào 8h qua Telegram', null);
    await checkSelection(repos, 'Tóm tắt các repo GitHub "GUI" vào 8h qua Telegram', ['acme/gui']);
    const named = 'Tóm tắt các repo GitHub GUI vào 8h rồi gửi Telegram';
    await checkSelection(repos, named, ['acme/gui']);
    await checkSelection(['acme/web'], named, null);
    await checkSelection(['acme/web'], 'Tóm tắt GitHub repos GUI vào 8h qua Telegram', null);
  });

  it('never infers a repository from the destination, its title or the schedule', async () => {
    const repos = ['acme/web', 'acme/engineering', 'acme/ops', 'acme/tai', 'acme/tom'];
    for (const delivery of [
      'gui vao nhom Telegram "Engineering"',
      'gui tai nhom Telegram "Engineering Ops"',
      'gửi tới nhóm Telegram Engineering',
      'via Telegram "Engineering"',
      'then send to Slack #engineering',
    ]) {
      const generic = `Summarize my repos ${delivery}`;
      await checkSelection(repos, generic, null);
      await checkSelection(repos, `Tóm tắt GitHub ${delivery}`, null);
      await checkSelection(repos, `Tóm tắt GitHub web ${delivery}`, ['acme/web']);
      await checkSelection(repos, `Tóm tắt repo web ${delivery}`, ['acme/web']);
      await checkSelection(['acme/web'], generic, ['acme/web']);
    }
    await checkSelection([...repos, 'acme/ict'], 'Tóm tắt GitHub web lúc 8h ICT gửi Telegram', ['acme/web']);
    await checkSelection(repos, 'Tóm tắt GitHub Engineering gửi Telegram "Ops"', ['acme/engineering']);
    await checkSelection(repos, 'Tóm tắt web trên GitHub gửi Telegram "Engineering"', ['acme/web']);
    await checkSelection(repos, 'Tóm tắt web GitHub gửi Telegram "Engineering"', ['acme/web']);
    await checkSelection(repos, 'Tóm tắt web và ops trên GitHub gửi Telegram "Engineering"', ['acme/ops', 'acme/web']);
    for (const title of ['"acme/engineering"', '“acme/engineering”', 'acme/engineering']) {
      await checkSelection(repos, `Tom tat cac repo GitHub gui vao nhom Telegram ${title}`, null);
      await checkSelection(repos, `Tóm tắt repo web gửi vào nhóm Telegram ${title}`, ['acme/web']);
      await checkSelection(['acme/secret'], `Tóm tắt GitHub gửi Telegram ${title}`, null);
      await checkSelection(['acme/secret'], `Tóm tắt GitHub nhóm ${title} rồi gửi Telegram`, null);
    }
    await checkSelection(['acme/tat', 'acme/web'], 'Tom tat GitHub gui vao nhom Telegram', null);
    await checkSelection(['acme/web', 'acme/gui'], 'Tom tat GitHub repo web, gui vao 8h sang qua Telegram', null);
    await checkSelection(repos, 'Tóm tắt repo web gửi Telegram rồi thêm repo forbidden', null);
  });

  it('keeps GUI before a time or GitHub source qualifier and enforces its scope', async () => {
    for (const when of ['vào 8h mỗi sáng', 'vào lúc 8 giờ', 'vao luc 08:00', 'trên GitHub vào 8h']) {
      const request = `Tóm tắt repo GUI ${when} rồi gửi Telegram`;
      await checkSelection(['acme/web', 'acme/gui'], request, ['acme/gui']);
      await checkSelection(['acme/web'], request, null);
      await checkSelection(['acme/web', 'acme/gui', 'org/gui'], request, null);
    }
  });

  describe('Task 2.2 scope-invariance, ambiguity, and cardinality invariants', () => {
    const clauseCollidingDecoys = [
      'acme/pr',
      'acme/daily',
      'acme/weekly',
      'acme/send',
      'acme/telegram',
      'acme/via',
      'acme/repo',
      'acme/then',
    ];
    const unrelatedDecoys = ['other/noise', 'zeta/secret'];

    it('keeps explicit selections invariant across scope order, unrelated repos, and clause-colliding repos', async () => {
      const cases: Array<{
        request: string;
        required: string[];
        expected: string[];
        staleDays: number;
      }> = [
        {
          request: 'Summarize GitHub repos daily.dev and web then send to Telegram',
          required: ['acme/daily.dev', 'acme/web'],
          expected: ['acme/daily.dev', 'acme/web'],
          staleDays: 2,
        },
        {
          request: 'Summarize GitHub repos web and send.app via Telegram',
          required: ['acme/web', 'acme/send.app'],
          expected: ['acme/send.app', 'acme/web'],
          staleDays: 2,
        },
        {
          request: 'Tóm tắt GitHub repos web.repo và worker.v2 và PR quá 7 ngày gửi Telegram',
          required: ['acme/web.repo', 'acme/worker.v2'],
          expected: ['acme/web.repo', 'acme/worker.v2'],
          staleDays: 7,
        },
        {
          request: 'Tóm tắt GitHub repos .github, web rồi gửi Telegram',
          required: ['acme/.github', 'acme/web'],
          expected: ['acme/.github', 'acme/web'],
          staleDays: 2,
        },
        {
          request: 'Tóm tắt GitHub repos weekly.tools and via.api và PR quá 7 ngày gửi Telegram',
          required: ['acme/weekly.tools', 'acme/via.api'],
          expected: ['acme/via.api', 'acme/weekly.tools'],
          staleDays: 7,
        },
        {
          request: 'Tóm tắt GitHub repo web và PR quá 7 ngày gửi Telegram',
          required: ['acme/web'],
          expected: ['acme/web'],
          staleDays: 7,
        },
        {
          request: 'Summarize GitHub repo web, daily at 9am via Telegram',
          required: ['acme/web'],
          expected: ['acme/web'],
          staleDays: 2,
        },
        {
          request: 'Tóm tắt GitHub repo acme/web.repo PR quá 7 ngày gửi Telegram',
          required: ['acme/web.repo'],
          expected: ['acme/web.repo'],
          staleDays: 7,
        },
        {
          request: 'Tóm tắt GitHub repo web và repo "pr" gửi Telegram',
          required: ['acme/web', 'acme/pr'],
          expected: ['acme/pr', 'acme/web'],
          staleDays: 2,
        },
      ];

      for (const tc of cases) {
        const dedup = (items: string[]) => [...new Set(items)];
        const scopeVariants = [
          dedup(tc.required),
          dedup([...tc.required].reverse()),
          dedup([...unrelatedDecoys, ...tc.required]),
          dedup([...tc.required, ...clauseCollidingDecoys]),
          dedup([...clauseCollidingDecoys, ...[...tc.required].reverse(), ...unrelatedDecoys]),
        ];
        for (const scope of scopeVariants) {
          await checkSelection(scope, tc.request, tc.expected, tc.staleDays);
        }
      }
    });

    it('rejects missing targets and ambiguous short names across owners, while allowing full owner/repo disambiguation', async () => {
      const trickyPairs = [
        ['daily.dev', 'web'],
        ['web', 'send.app'],
        ['web.repo', 'web'],
        ['.github', 'web'],
        ['weekly.tools', 'via.api'],
        ['worker.v2', 'web'],
      ] as const;

      for (const [first, second] of trickyPairs) {
        const shortReq = `Tóm tắt GitHub repos ${first} và ${second} và PR quá 7 ngày gửi Telegram`;
        const fullReq = `Tóm tắt GitHub repos acme/${first} và acme/${second} và PR quá 7 ngày gửi Telegram`;
        const expected = [`acme/${first}`, `acme/${second}`].sort((a, b) => a.localeCompare(b));

        // Dropping either target must reject (even when only one valid repo remains in scope)
        await checkSelection([`acme/${first}`], shortReq, null, 7);
        await checkSelection([`acme/${second}`], shortReq, null, 7);
        await checkSelection([`acme/${first}`, 'acme/secret'], shortReq, null, 7);
        await checkSelection([`acme/${second}`, 'acme/secret'], shortReq, null, 7);

        // Adding a second owner for either short name rejects short-name request
        const dupFirstScope = [`acme/${first}`, `acme/${second}`, `beta/${first}`];
        const dupSecondScope = [`acme/${first}`, `acme/${second}`, `beta/${second}`];
        await checkSelection(dupFirstScope, shortReq, null, 7);
        await checkSelection(dupSecondScope, shortReq, null, 7);

        // Explicit owner/repo disambiguates cleanly against the exact same multi-owner scopes
        await checkSelection(dupFirstScope, fullReq, expected, 7);
        await checkSelection(dupSecondScope, fullReq, expected, 7);
      }
    });

    it('allows 5 distinct repos, blocks 6 distinct repos, and deduplicates repeated mentions', async () => {
      const sixRepos = [
        'acme/daily.dev',
        'acme/send.app',
        'acme/web',
        'acme/web.repo',
        'acme/worker.v2',
        'acme/.github',
      ];
      const fiveExpected = [
        'acme/daily.dev',
        'acme/send.app',
        'acme/web',
        'acme/web.repo',
        'acme/worker.v2',
      ];

      // Exactly 5 distinct repos -> allowed
      await checkSelection(
        sixRepos,
        'Tóm tắt GitHub repos daily.dev, send.app, web, web.repo và worker.v2 rồi gửi Telegram',
        fiveExpected,
      );

      // 6 distinct repos -> rejected
      await checkSelection(
        sixRepos,
        'Tóm tắt GitHub repos daily.dev, send.app, web, web.repo, worker.v2 và .github rồi gửi Telegram',
        null,
      );

      // Repeated mentions (same token, case variant, short + fullName) count once -> still 5 distinct repos
      await checkSelection(
        sixRepos,
        'Tóm tắt GitHub repos daily.dev, web, WEB, acme/web, send.app, web.repo, acme/worker.v2 và worker.v2 rồi gửi Telegram',
        fiveExpected,
      );
      await checkSelection(
        sixRepos,
        'Tóm tắt GitHub repos daily.dev, acme/daily.dev và DAILY.DEV rồi gửi Telegram',
        ['acme/daily.dev'],
      );
    });

    it('Round 12 review fixes: blocks implicit fallback leaks, standalone/quoted owner/repo traps, greedy drops, and continuation collisions', async () => {
      // C4: generic prompts (including Case H) must NOT match prose/time/repo words via implicit fallback
      await checkSelection(
        ['acme/web', 'acme/morning'],
        'Summarize my repos every morning and send to Telegram',
        null,
      );
      await checkSelection(
        ['acme/web', 'acme/repos'],
        'Summarize my repos every morning and send to Telegram',
        null,
      );
      await checkSelection(['acme/web', 'acme/repo'], 'Tóm tắt các repo GitHub gửi Telegram', null);
      await checkSelection(['acme/web', 'acme/via'], 'Summarize my repos via Telegram', null);
      await checkSelection(['acme/web', 'acme/at'], 'Summarize my repos daily at 9am via Telegram', null);
      await checkSelection(['acme/web', 'acme/9am'], 'Summarize my repos daily at 9am via Telegram', null);
      await checkSelection(['acme/web', 'acme/monthly'], 'Summarize GitHub repos monthly and send to Telegram', null);
      await checkSelection(['acme/web'], 'Summarize GitHub repos monthly and send to Telegram', ['acme/web']);

      // C1 & C2: standalone owner/repo lists, hoặc/or ambiguity, and quoted standalone owner/repo
      await checkSelection(
        ['acme/web', 'acme/mobile'],
        'Tóm tắt acme/web hoặc acme/mobile gửi Telegram',
        null,
      );
      await checkSelection(
        ['acme/web', 'acme/send.app'],
        'Summarize acme/web and send.app via Telegram',
        ['acme/send.app', 'acme/web'],
      );
      await checkSelection(['acme/web'], 'Tóm tắt acme/web và forbidden rồi gửi Telegram', null);
      await checkSelection(['acme/secret'], 'Tóm tắt "acme/forbidden" gửi Telegram', null);
      await checkSelection(['acme/web'], 'Tóm tắt acme/web và "acme/forbidden" gửi Telegram', null);
      await checkSelection(['acme/web', 'beta/web'], 'Tóm tắt "acme/web" gửi Telegram', ['acme/web']);
      await checkSelection(['acme/secret'], 'Tóm tắt "acme/web gửi Telegram', null);

      // C3: greedy clause traps fail closed instead of dropping trailing/out-of-scope repos
      await checkSelection(
        ['acme/web'],
        'Summarize GitHub repos web, daily, forbidden then send to Telegram',
        null,
      );
      await checkSelection(
        ['acme/web', 'acme/daily', 'acme/mobile'],
        'Summarize GitHub repos web, daily and mobile then send to Telegram',
        null,
      );
      await checkSelection(
        ['acme/web'],
        'Summarize GitHub repos web, send, and forbidden then send to Telegram',
        null,
      );
      await checkSelection(
        ['acme/secret'],
        'Summarize GitHub repos daily and forbidden then send to Telegram',
        null,
      );

      // C5: continuation clauses stay invariant whether colliding decoy repo is in scope or not
      for (const [req, decoy] of [
        ['Tóm tắt GitHub repo web và issues gửi Telegram', 'acme/issues'],
        ['Summarize GitHub repo web and pull-requests via Telegram', 'acme/pull-requests'],
        ['Tóm tắt GitHub repo web, 09:00 gửi Telegram', 'acme/09'],
        ['Summarize GitHub repo web, 9am via Telegram', 'acme/9am'],
        ['Tóm tắt GitHub repo web, 8h gửi Telegram', 'acme/8h'],
        ['Tóm tắt GitHub repo web, chatId: -100999888 gửi Telegram', 'acme/chatid'],
        ['Summarize GitHub repo web, Mondays at 9am via Telegram', 'acme/mondays'],
        ['Tom tat GitHub repo web, moi ngay gui Telegram', 'acme/moi'],
        ['Tóm tắt GitHub repo web và Gmail gửi Telegram', 'acme/gmail'],
      ] as const) {
        await checkSelection(['acme/web', decoy], req, ['acme/web']);
        await checkSelection(['acme/web'], req, ['acme/web']);
      }

      // I6 & I7: repo pr before English prepositions and malformed dot-prefixed targets
      await checkSelection(['acme/secret'], 'Summarize GitHub repo pr for me via Telegram', null);
      await checkSelection(['acme/pr', 'acme/secret'], 'Summarize GitHub repo pr for me via Telegram', ['acme/pr']);
      await checkSelection(['acme/secret'], 'Tóm tắt repo ./web gửi Telegram', null);
      await checkSelection(['acme/secret'], 'Tóm tắt repo ..foo gửi Telegram', null);
    });
  });

  describe('Round 12 acceptance table (A–H) and variants', () => {
    it('A: treats daily.dev as explicit repo name and rejects when out of scope', async () => {
      await checkSelection(
        ['acme/secret'],
        'Summarize GitHub repos daily.dev then send to Telegram',
        null,
      );
    });

    it('B: selects daily.dev and web together and rejects when any target is missing', async () => {
      const reqB = 'Summarize GitHub repos daily.dev and web then send to Telegram';
      await checkSelection(['acme/daily.dev', 'acme/web', 'acme/secret'], reqB, ['acme/daily.dev', 'acme/web']);
      await checkSelection(['acme/web'], reqB, null);
      await checkSelection(['acme/daily.dev'], reqB, null);
      await checkSelection(['acme/web', 'acme/secret'], reqB, null);
    });

    it('C: selects web and send.app together and rejects when any target is missing', async () => {
      const reqC = 'Summarize GitHub repos web and send.app via Telegram';
      await checkSelection(['acme/web', 'acme/send.app'], reqC, ['acme/send.app', 'acme/web']);
      await checkSelection(['acme/web'], reqC, null);
      await checkSelection(['acme/send.app'], reqC, null);
    });

    it('D: keeps PR stale clause separate from acme/pr across scopes', async () => {
      const reqD = 'Tóm tắt GitHub repo web và PR quá 7 ngày gửi Telegram';
      await checkSelection(['acme/web', 'acme/pr'], reqD, ['acme/web'], 7);
      await checkSelection(['acme/web'], reqD, ['acme/web'], 7);
    });

    it('E: keeps daily schedule clause separate from acme/daily across scopes', async () => {
      const reqE = 'Summarize GitHub repo web, daily at 9am via Telegram';
      await checkSelection(['acme/web', 'acme/daily'], reqE, ['acme/web'], 2);
      await checkSelection(['acme/web'], reqE, ['acme/web'], 2);
    });

    it('F: does not reopen repo list from .repo inside acme/web.repo', async () => {
      const reqF = 'Tóm tắt GitHub repo acme/web.repo PR quá 7 ngày gửi Telegram';
      await checkSelection(['acme/web.repo', 'acme/pr'], reqF, ['acme/web.repo'], 7);
      await checkSelection(['acme/web.repo'], reqF, ['acme/web.repo'], 7);
    });

    it('G: preserves explicitly quoted keyword-colliding repo name', async () => {
      await checkSelection(
        ['acme/web', 'acme/pr'],
        'Tóm tắt GitHub repo web và repo "pr" gửi Telegram',
        ['acme/pr', 'acme/web'],
        2,
      );
    });

    it('H and controls: handles generic plural repos and delivery continuations', async () => {
      const reqH = 'Summarize my repos every morning and send to Telegram';
      await checkSelection(['acme/web'], reqH, ['acme/web'], 2);
      await checkSelection(['acme/web', 'acme/daily'], reqH, null);
      await checkSelection(['acme/web', 'acme/mobile'], 'Tóm tắt repo web và mobile rồi gửi Telegram', [
        'acme/mobile',
        'acme/web',
      ]);
      await checkSelection(['acme/web', 'acme/mobile'], 'Tóm tắt repo web và forbidden rồi gửi Telegram', null);
    });
  });

  it('preserves explicit targets after GitHub and distinguishes numeric repos from dates', async () => {
    for (const target of ['repo report', 'repo GitHub report', 'repo GitHub: report', 'repo GitHub “report”']) {
      const request = `Tóm tắt ${target} gửi Telegram`;
      await checkSelection(['acme/ati'], request, null);
      await checkSelection(['acme/ati', 'acme/report'], request, ['acme/report']);
    }
    for (const target of ['repo "123/456"', 'repo 123/456', 'repo GitHub 123/456']) {
      const request = `Tóm tắt ${target} gửi Telegram`;
      await checkSelection(['acme/ati'], request, null);
      await checkSelection(['acme/ati', '123/456'], request, ['123/456']);
    }
    for (const date of ['12/12', '12/12/2026']) {
      await checkSelection(['acme/ati', '12/12'], `Tóm tắt repo acme/ati ngày ${date} gửi Telegram`, ['acme/ati']);
    }
    await checkSelection(['acme/ati'], 'Tóm tắt các repo GitHub gửi Telegram', ['acme/ati']);
  });

  it('keeps the full repo list before delivery clauses or rejects the entire request', async () => {
    const repos = ['acme/web', 'acme/mobile'];
    const expected = ['acme/mobile', 'acme/web'];
    for (const request of [
      'Tóm tắt repo web và mobile gửi Telegram',
      'Tóm tắt repo web và mobile rồi gửi Telegram',
      'Tóm tắt repo web, mobile sau đó gửi Telegram',
      'Summarize repos web and mobile then send to Telegram',
      'Tóm tắt repo web, mobile, rồi gửi Telegram',
      'Tóm tắt repo web và mobile bằng tiếng Việt gửi Telegram',
    ]) {
      await checkSelection(repos, request, expected);
    }
    for (const request of [
      'Tóm tắt repo web và forbidden rồi gửi Telegram',
      'Tóm tắt repo web, forbidden sau đó gửi Telegram',
      'Summarize repos web and forbidden then send to Telegram',
      'Tóm tắt repo web và “mobile gửi Telegram',
      'Tóm tắt repo web, mobile hoặc backend gửi Telegram',
      'Tóm tắt repo web và report gửi Telegram',
      'Tóm tắt repo web và repo GitHub report gửi Telegram',
      'Tóm tắt repo web và repo GitHub gửi Telegram',
      'Tóm tắt repo web và repo:',
      'Tóm tắt repo web và GitHub forbidden gửi Telegram',
      'Tóm tắt repo web và slack rồi gửi Telegram',
      'Tóm tắt repo web và “mobile” hoặc backend gửi Telegram',
    ]) {
      await checkSelection(repos, request, null);
    }
    await checkSelection([...repos, 'other/mobile'], 'Tóm tắt repo web và mobile rồi gửi Telegram', null);
    await checkSelection(
      [...repos, 'acme/report'],
      'Tóm tắt repo web và repo GitHub report gửi Telegram',
      ['acme/report', 'acme/web'],
    );
  });

  it('distinguishes generic schedules and delivery clauses from explicit names', async () => {
    for (const suffix of ['every morning and send to Telegram', 'daily', 'weekly', 'via Telegram']) {
      const request = `Summarize my repos ${suffix}`;
      await checkSelection(['acme/ati'], request, ['acme/ati']);
      await checkSelection(['acme/ati', 'acme/daily'], request, null);
    }
    await checkSelection(['acme/ati', 'acme/daily'], 'Tóm tắt repo "daily" gửi Telegram', ['acme/daily']);
    await checkSelection(['acme/ati', 'acme/daily'], 'Tóm tắt repo GitHub daily gửi Telegram', ['acme/daily']);
    await checkSelection(['acme/ati'], 'Tóm tắt repo GitHub daily gửi Telegram', null);
    await checkSelection(['acme/web'], 'Tóm tắt repo web và repo GitHub: gửi Telegram', null);
    await checkSelection(['acme/web', 'acme/report'], 'Tóm tắt repo web, report rồi gửi Telegram', ['acme/report', 'acme/web']);
    await checkSelection(['acme/ati', 'acme/daily'], 'Tóm tắt repo GitHub: daily gửi Telegram', ['acme/daily']);
    await checkSelection(['acme/ati', 'acme/daily'], 'Summarize repo daily then send to Telegram', ['acme/daily']);
    await checkSelection(['acme/ati', 'acme/repo'], 'Tóm tắt acme/repo PR gửi Telegram', ['acme/repo']);
    await checkSelection(['acme/ati', 'acme/trello'], 'Tóm tắt repo ati và repo Trello gửi Telegram', ['acme/ati', 'acme/trello']);
    await checkSelection(['acme/ati', 'acme/report'], 'Tóm tắt repo ati và GitHub report rồi gửi Telegram', ['acme/ati', 'acme/report']);
  });

  it('validates select edge cases and never substitutes explicitly named out-of-scope repos', async () => {
    const ghState = {
      status: 'connected',
      connection: {
        credentialId: randomUUID(),
        githubUserId: '42',
        login: 'octo',
        repos: ['org/only-one'],
      },
      memberRepos: [{ repoId: '101', fullName: 'org/only-one', name: 'only-one' }],
    };

    const resolver = createGitHubSourceParamsResolver({
      githubConnection: async () => ghState,
    });

    const baseCtx = {
      userId: randomUUID(),
      workspaceMode: 'personal' as const,
      workspaceId: null,
      plugin: createGitHubPlugin({ enableDigestSource: true }),
      binding: {
        pluginId: GITHUB_SERVICE.id,
        bindingKey: 'native:github',
        credentialId: ghState.connection.credentialId,
        identityVersion: 1,
      },
      purpose: 'select' as const,
      services: ['github', 'slack'],
    };

    // Never substitute an explicitly named out-of-scope repo with the sole in-scope repo
    const wrongRepo = await resolver({
      ...baseCtx,
      request: 'Mỗi sáng tóm tắt repo org/forbidden gửi Slack',
    });
    expect(wrongRepo.ok).toBe(false);

    // Reject write intent
    const writeReq = await resolver({
      ...baseCtx,
      request: 'Mỗi sáng tạo issue trên org/only-one gửi Slack',
    });
    expect(writeReq.ok).toBe(false);

    // Reject staleDays out of range (0 / 15)
    expect((await resolver({ ...baseCtx, request: 'Tóm tắt PR quá 0 ngày trên org/only-one' })).ok).toBe(false);
    expect((await resolver({ ...baseCtx, request: 'Tóm tắt PR quá 15 ngày trên org/only-one' })).ok).toBe(false);

    // Auto-select sole repo only when no explicit repo was named; default staleDays = 2
    const autoOk = await resolver({
      ...baseCtx,
      request: 'Mỗi sáng gửi bản tin GitHub qua Slack',
    });
    expect(autoOk).toEqual({
      ok: true,
      params: { repos: ['org/only-one'], staleDays: 2 },
    });

    // Reject explicit out-of-scope short repos even when only one repo is in scope or paired with a valid full name
    for (const request of [
      'Mỗi sáng tóm tắt GitHub repo forbidden gửi Slack',
      'Tóm tắt repo org/only-one và repo forbidden gửi Slack',
      'Tóm tắt repository only-one, forbidden gửi Slack',
      'Tóm tắt repo .github gửi Slack',
      'Tóm tắt repo “forbidden” gửi Slack',
      'Tóm tắt repo ‘forbidden’ gửi Slack',
      'Tóm tắt repo org/only-one và repo “forbidden” gửi Slack',
      'Tóm tắt repo report gửi Slack',
      'Tóm tắt repo 123 gửi Slack',
      'Tóm tắt repository only-one, 123 gửi Slack',
      'Tóm tắt repo a/b/c gửi Slack',
      'Tóm tắt repo org/only-one- gửi Slack',
      'Tóm tắt repo org/only-one/extra gửi Slack',
      'Tóm tắt repo GitHub forbidden gửi Slack',
      'Tóm tắt repo GitHub 123 gửi Slack',
      'Tóm tắt repo GitHub org/only-one và forbidden gửi Slack',
      'Tóm tắt repo org/only-one và repo GitHub forbidden gửi Slack',
    ]) {
      expect((await resolver({ ...baseCtx, request })).ok, request).toBe(false);
    }
    for (const request of [
      'Tóm tắt repo ONLY-one gửi Slack',
      'Tóm tắt repo “only-one” gửi Slack',
      'Mỗi sáng gửi bản tin GitHub qua Slack',
      'Mỗi sáng ngày 12/12 tóm tắt GitHub gửi Slack',
      'Mỗi sáng lấy PR quá 2 ngày trên repo GitHub org/only-one gửi Slack',
      'Tóm tắt các repo GitHub gửi Slack',
      'Mỗi sáng tóm tắt repo org/only-one và xem thẻ Trello gửi Telegram',
      'Tóm tắt repo org/only-one và pull request quá 3 ngày gửi Slack',
      'Tóm tắt repo org/only-one, sau đó gửi Slack',
      'Summarize repo org/only-one and post to Slack',
      'Tóm tắt repo org/only-one và email chưa đọc gửi Telegram',
      'Tóm tắt repo org/only-one. Gửi Slack',
      'Mỗi sáng gửi bản tin repo org/only-one.',
    ]) {
      expect(await resolver({ ...baseCtx, request }), request).toMatchObject({
        ok: true,
        params: { repos: ['org/only-one'] },
      });
    }

    // Clause continuations / other sources must NOT pull in in-scope repos named pull/email/post/trello
    ghState.memberRepos = [
      { repoId: '101', fullName: 'org/only-one', name: 'only-one' },
      { repoId: '102', fullName: 'org/pull', name: 'pull' },
      { repoId: '103', fullName: 'org/email', name: 'email' },
      { repoId: '104', fullName: 'org/post', name: 'post' },
      { repoId: '105', fullName: 'org/trello', name: 'trello' },
    ];
    ghState.connection.repos = ghState.memberRepos.map((r) => r.fullName);
    for (const [request, expected] of [
      ['Tóm tắt repo org/only-one và pull request quá 3 ngày gửi Slack', { repos: ['org/only-one'], staleDays: 3 }],
      ['Tóm tắt repo only-one và pull request quá 3 ngày gửi Slack', { repos: ['org/only-one'], staleDays: 3 }],
      ['Tóm tắt repo org/only-one và email chưa đọc gửi Telegram', { repos: ['org/only-one'], staleDays: 2 }],
      ['Summarize repo org/only-one and post to Slack', { repos: ['org/only-one'], staleDays: 2 }],
      ['Tóm tắt repo org/only-one và Trello gửi Slack', { repos: ['org/only-one'], staleDays: 2 }],
      ['Mỗi sáng tóm tắt repo org/only-one và xem thẻ Trello gửi Telegram', { repos: ['org/only-one'], staleDays: 2 }],
      ['Tóm tắt repo org/only-one và repo pull gửi Slack', { repos: ['org/only-one', 'org/pull'], staleDays: 2 }],
    ] as const) {
      expect(await resolver({ ...baseCtx, request }), request).toEqual({ ok: true, params: expected });
    }
    // Implicit matching must ignore service/stopword repo names when no repo keyword or owner/repo was given
    expect(
      (await resolver({ ...baseCtx, request: 'Mỗi sáng gửi bản tin GitHub qua Trello' })).ok,
    ).toBe(false);

    // Duplicate short name must not match ambiguously
    ghState.memberRepos = [
      { repoId: '1', fullName: 'team-a/api', name: 'api' },
      { repoId: '2', fullName: 'team-b/api', name: 'api' },
    ];
    ghState.connection.repos = ['team-a/api', 'team-b/api'];
    const dupShort = await resolver({
      ...baseCtx,
      request: 'Tóm tắt repo api mỗi sáng',
    });
    expect(dupShort.ok).toBe(false);

    // Mixed valid fullName + ambiguous short name (unquoted or curly-quoted) must reject the entire selection
    for (const request of [
      'Tóm tắt repo team-a/api và repo api gửi Slack',
      'Tóm tắt repo team-a/api và repo “api” gửi Slack',
      'Tóm tắt repo team-a/api và repo ‘api’ gửi Slack',
    ]) {
      expect((await resolver({ ...baseCtx, request })).ok, request).toBe(false);
    }

    // In-scope repos whose short names collide with stopwords or digits must be retained when explicitly named after `repo`
    ghState.memberRepos = [
      { repoId: '1', fullName: 'team-a/api', name: 'api' },
      { repoId: '3', fullName: 'team-a/report', name: 'report' },
      { repoId: '4', fullName: 'team-a/123', name: '123' },
    ];
    ghState.connection.repos = ['team-a/api', 'team-a/report', 'team-a/123'];
    expect(
      await resolver({ ...baseCtx, request: 'Tóm tắt repo team-a/api và repo report gửi Slack' }),
    ).toEqual({
      ok: true,
      params: { repos: ['team-a/api', 'team-a/report'], staleDays: 2 },
    });
    expect(
      await resolver({ ...baseCtx, request: 'Tóm tắt repo 123 gửi Slack' }),
    ).toEqual({
      ok: true,
      params: { repos: ['team-a/123'], staleDays: 2 },
    });
    expect(
      await resolver({ ...baseCtx, request: 'Tóm tắt repo GitHub "report" gửi Slack' }),
    ).toEqual({
      ok: true,
      params: { repos: ['team-a/report'], staleDays: 2 },
    });
    ghState.memberRepos = [
      { repoId: '101', fullName: 'org/only-one', name: 'only-one' },
      { repoId: '12', fullName: 'team-b/worker.v2', name: 'worker.v2' },
    ];
    ghState.connection.repos = ['org/only-one', 'team-b/worker.v2'];
    expect(
      await resolver({ ...baseCtx, request: 'Tóm tắt repo GitHub org/only-one, worker.v2 gửi Slack' }),
    ).toEqual({
      ok: true,
      params: { repos: ['org/only-one', 'team-b/worker.v2'], staleDays: 2 },
    });
    expect(
      await resolver({ ...baseCtx, request: 'Tóm tắt repo team-b/worker.v2.' }),
    ).toEqual({
      ok: true,
      params: { repos: ['team-b/worker.v2'], staleDays: 2 },
    });

    // Restore duplicate api repos before explicit fullName disambiguation check
    ghState.memberRepos = [
      { repoId: '1', fullName: 'team-a/api', name: 'api' },
      { repoId: '2', fullName: 'team-b/api', name: 'api' },
    ];
    ghState.connection.repos = ['team-a/api', 'team-b/api'];

    // Explicit fullName disambiguates cleanly and parses staleDays
    const fullNameOk = await resolver({
      ...baseCtx,
      request: 'Tóm tắt team-b/api PR quá 7 ngày gửi Slack',
    });
    expect(fullNameOk).toEqual({
      ok: true,
      params: { repos: ['team-b/api'], staleDays: 7 },
    });

    // Two distinct repos: mixed explicit fullName + valid short name (with dots/quotes) both resolve; dates & destinations ignored
    ghState.memberRepos = [
      { repoId: '11', fullName: 'team-a/web', name: 'web' },
      { repoId: '12', fullName: 'team-b/worker.v2', name: 'worker.v2' },
    ];
    ghState.connection.repos = ['team-a/web', 'team-b/worker.v2'];
    const mixedValid = await resolver({
      ...baseCtx,
      request: 'Tóm tắt repo team-a/web và repo worker.v2 ngày 12/12 gửi Slack',
    });
    expect(mixedValid).toEqual({
      ok: true,
      params: { repos: ['team-a/web', 'team-b/worker.v2'], staleDays: 2 },
    });
    const quotedList = await resolver({
      ...baseCtx,
      request: 'Tóm tắt repository "web", "worker.v2" gửi Telegram',
    });
    expect(quotedList).toEqual({
      ok: true,
      params: { repos: ['team-a/web', 'team-b/worker.v2'], staleDays: 2 },
    });
    expect(
      (await resolver({ ...baseCtx, request: 'Tóm tắt repo web, forbidden gửi Telegram' })).ok,
    ).toBe(false);

    // Restore team-b/api for time-only update check
    ghState.memberRepos = [
      { repoId: '1', fullName: 'team-a/api', name: 'api' },
      { repoId: '2', fullName: 'team-b/api', name: 'api' },
    ];
    ghState.connection.repos = ['team-a/api', 'team-b/api'];

    // Time-only schedule update preserves existing repos and staleDays
    const timeOnly = await resolver({
      ...baseCtx,
      request: 'Đổi giờ chạy lịch sang 09:00',
      existingEntry: {
        pluginId: 'github',
        binding: baseCtx.binding,
        params: { repos: ['team-b/api'], staleDays: 5 },
      },
    });
    expect(timeOnly).toEqual({
      ok: true,
      params: { repos: ['team-b/api'], staleDays: 5 },
    });

    // Param validators reject >5 repos, bad types, 0/15
    expect(validateGitHubDigestParams({ repos: ['a/1', 'a/2', 'a/3', 'a/4', 'a/5', 'a/6'], staleDays: 2 })).toBeTruthy();
    expect(validateGitHubDigestParams({ repos: ['org/repo'], staleDays: 0 })).toBeTruthy();
    expect(validateGitHubDigestParams({ repos: ['org/repo'], staleDays: 15 })).toBeTruthy();
    expect(validateGitHubDigestParams({ repos: ['org/repo'], staleDays: '2' as any })).toBeTruthy();
    expect(normalizeGitHubDigestParams({ repos: ['z/b', 'a/c', 'A/c'] })).toEqual({
      repos: ['a/c', 'z/b'],
      staleDays: 2,
    });
  });

  it('verify never reselects sources and detects revoked or same-name swapped repoId', async () => {
    let liveScopeChecks = 0;
    let substitutedRepos = 0;
    const sends = 0;
    const credId = randomUUID();
    const userId = randomUUID();

    let liveMemberRepos = [
      { repoId: '101', fullName: 'org/alpha', name: 'alpha' },
      { repoId: '102', fullName: 'org/beta', name: 'beta' },
    ];

    const ghPlugin: ServicePlugin = createGitHubPlugin({
      githubConnection: async () => {
        liveScopeChecks += 1;
        return {
          status: 'connected',
          connection: {
            credentialId: credId,
            githubUserId: '777',
            login: 'octo-verify',
            repos: liveMemberRepos.map((r) => r.fullName),
          },
          memberRepos: liveMemberRepos,
        };
      },
    });

    const sourceParamsResolvers = new Map([
      [
        GITHUB_SERVICE.id,
        createGitHubSourceParamsResolver({
          githubConnection: async () => {
            // Re-use same lookup counter from plugin via single shared call in this check
            return {
              status: 'connected',
              connection: {
                credentialId: credId,
                githubUserId: '777',
                login: 'octo-verify',
                repos: liveMemberRepos.map((r) => r.fullName),
              },
              memberRepos: liveMemberRepos,
            };
          },
        }),
      ],
    ]);

    const bindingResolver = createGenericDigestBindingResolver({
      sourceParamsResolvers,
      requiredSourceResolverPluginIds: new Set([GITHUB_SERVICE.id]),
    });

    const initialRuntime = await ghPlugin.resolveRuntime({
      userId,
      workspaceMode: 'personal',
      workspaceId: null,
      phase: 'planning',
    });
    expect(initialRuntime).toBeTruthy();

    const approvedEntry: GenericDigestSourceEntry = {
      pluginId: GITHUB_SERVICE.id,
      binding: initialRuntime!.bindings['native:github']!,
      params: { repos: ['org/alpha', 'org/beta'], staleDays: 2 },
    };

    // Revoke one repo and swap the other with same fullName but DIFFERENT repoId
    liveMemberRepos = [{ repoId: '999', fullName: 'org/alpha', name: 'alpha' }];
    liveScopeChecks = 0;

    const verifyRes = await bindingResolver.resolveSource({
      userId,
      workspaceMode: 'personal',
      workspaceId: null,
      plugin: ghPlugin,
      request: 'Tóm tắt org/alpha mỗi sáng',
      services: ['github', 'slack'],
      purpose: 'verify',
      existingEntry: approvedEntry,
    });
    expect(verifyRes.ok).toBe(false);
    if (verifyRes.ok) substitutedRepos += 1;

    expect([liveScopeChecks, substitutedRepos, sends]).toEqual([1, 0, 0]);

    // Missing required resolver fails closed
    const missingResolver = createGenericDigestBindingResolver({
      requiredSourceResolverPluginIds: new Set([GITHUB_SERVICE.id]),
    });
    const missingRes = await missingResolver.resolveSource({
      userId,
      workspaceMode: 'personal',
      workspaceId: null,
      plugin: ghPlugin,
      request: 'Tóm tắt',
      services: ['github', 'slack'],
      purpose: 'verify',
      existingEntry: approvedEntry,
    });
    expect(missingRes.ok).toBe(false);
  });

  it('verifyNativeDigestScopeInTx detects same-name repoId swap and deadlocks never occur with GitHubTeamRepo.replace (PG16)', async () => {
    const userId = await createSyntheticUser(ctx.pool, 'Scope Lock User', 'd3scope');
    const scopeId = `personal:${userId}`;
    const writerPool = ctx.createWorkerPool({ max: 2, applicationName: 'd3-scope-writer' });
    const readerPool = ctx.createWorkerPool({ max: 2, applicationName: 'd3-scope-reader' });
    const teamRepo = new GitHubTeamRepo(writerPool);

    await teamRepo.replace({
      scopeId,
      chosenBy: userId,
      repos: [
        { repoId: '100', fullName: 'org/alpha', name: 'alpha' },
        { repoId: '101', fullName: 'org/beta', name: 'beta' },
      ],
    });

    const verifyInTx = createVerifyNativeDigestScopeInTx();
    const config = {
      version: 1 as const,
      workspaceMode: 'personal' as const,
      workspaceId: null,
      sources: [
        {
          pluginId: 'github',
          binding: {
            pluginId: 'github',
            bindingKey: 'native:github',
            credentialId: randomUUID(),
            identityVersion: 1,
            metadata: {
              repoEntries: [
                { repoId: '100', fullName: 'org/alpha' },
                { repoId: '101', fullName: 'org/beta' },
              ],
            },
          },
          params: { repos: ['org/alpha', 'org/beta'], staleDays: 2 },
        },
      ],
      destination: {
        pluginId: 'slack',
        binding: {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: randomUUID(),
          identityVersion: 1,
        },
        target: { channelId: 'C1' },
      },
      includeAiSummary: false,
      configHash: 'a'.repeat(64),
    };

    // Pass when DB scope matches
    const client = await readerPool.connect();
    try {
      await client.query('BEGIN');
      expect(
        await verifyInTx(client, { userId, workspaceMode: 'personal', workspaceId: null, config }),
      ).toEqual({ ok: true });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Concurrent writer + reader stress loop must complete cleanly with zero deadlocks
    await Promise.all([
      (async () => {
        for (let i = 0; i < 10; i++) {
          await teamRepo.replace({
            scopeId,
            chosenBy: userId,
            repos: [
              { repoId: '100', fullName: 'org/alpha', name: 'alpha' },
              { repoId: '101', fullName: 'org/beta', name: 'beta' },
            ],
          });
        }
      })(),
      (async () => {
        for (let i = 0; i < 10; i++) {
          const c = await readerPool.connect();
          try {
            await c.query('BEGIN');
            await verifyInTx(c, { userId, workspaceMode: 'personal', workspaceId: null, config });
            await c.query('COMMIT');
          } finally {
            c.release();
          }
        }
      })(),
    ]);

    // Same fullName with different repoId MUST be rejected inside TX (even though service_credentials.xmin is untouched)
    await teamRepo.replace({
      scopeId,
      chosenBy: userId,
      repos: [
        { repoId: '999', fullName: 'org/alpha', name: 'alpha' },
        { repoId: '101', fullName: 'org/beta', name: 'beta' },
      ],
    });
    const checkClient = await readerPool.connect();
    try {
      await checkClient.query('BEGIN');
      const res = await verifyInTx(checkClient, {
        userId,
        workspaceMode: 'personal',
        workspaceId: null,
        config,
      });
      await checkClient.query('COMMIT');
      expect(res.ok).toBe(false);
    } finally {
      checkClient.release();
    }
  });

  it('late weekly tick uses scheduled due time across two sources and matches legacy reader parity', async () => {
    const userId = await createSyntheticUser(ctx.pool, 'Weekly Window User', 'd3win');
    const convId = (
      await ctx.pool.query<{ id: string }>(
        'INSERT INTO conversations (user_id) VALUES ($1) RETURNING id',
        [userId],
      )
    ).rows[0]!.id;

    const observedWindows: Array<{ pluginId: string; dueAtIso: string; prevIso: string | null }> = [];
    const observedQueries: Array<{ repo: string; query: string }> = [];

    const ghSource = createGitHubDigestSource({
      getAdapter: async () => ({
        execute: async (_tool: string, args: { repo: string; query: string }) => {
          observedQueries.push({ repo: args.repo, query: args.query });
          if (args.query.includes('created:') && args.query.includes('..')) {
            return [{ number: 1, title: 'New issue' }];
          }
          if (args.query.includes('is:pr')) {
            return [{ number: 2, title: 'Stale PR' }];
          }
          return [{ number: 3, title: 'Unassigned issue' }];
        },
      }),
    });

    const ghPlugin: ServicePlugin = {
      id: 'github',
      kind: 'native',
      displayName: 'GitHub',
      description: 'GitHub',
      ui: { category: 'dev', iconKey: 'github', connectMode: 'oauth2' },
      resolveRuntime: async () => ({
        pluginId: 'github',
        tools: [],
        bindings: {
          'native:github': {
            pluginId: 'github',
            bindingKey: 'native:github',
            credentialId: 'cred-gh-win',
            identityVersion: 1,
          },
        },
        toolBindings: {},
        createAdapter: async () => ({ execute: async () => ({}) }),
      }),
      digestSource: {
        ...ghSource,
        readItems: async (readCtx) => {
          observedWindows.push({
            pluginId: 'github',
            dueAtIso: readCtx.window.dueAt.toISOString(),
            prevIso: readCtx.window.previousScheduledDueAt?.toISOString() ?? null,
          });
          return ghSource.readItems(readCtx);
        },
      },
    };

    const secondSource: ServicePlugin = {
      id: 'mock_second',
      kind: 'native',
      displayName: 'Second Source',
      description: 'Second Source',
      ui: { category: 'pm', iconKey: 'mock', connectMode: 'oauth2' },
      resolveRuntime: async () => ({
        pluginId: 'mock_second',
        tools: [],
        bindings: {
          'native:mock_second': {
            pluginId: 'mock_second',
            bindingKey: 'native:mock_second',
            credentialId: 'cred-sec-win',
            identityVersion: 1,
          },
        },
        toolBindings: {},
        createAdapter: async () => ({ execute: async () => ({}) }),
      }),
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateParams: () => null,
        readItems: async (readCtx) => {
          observedWindows.push({
            pluginId: 'mock_second',
            dueAtIso: readCtx.window.dueAt.toISOString(),
            prevIso: readCtx.window.previousScheduledDueAt?.toISOString() ?? null,
          });
          return { items: [{ id: 's1', title: 'Second item' }] };
        },
      },
    };

    const slackPlugin: ServicePlugin = {
      id: 'slack',
      kind: 'native',
      displayName: 'Slack',
      description: 'Slack',
      ui: { category: 'chat', iconKey: 'slack', connectMode: 'shared_credentials' },
      resolveRuntime: async () => ({
        pluginId: 'slack',
        tools: [],
        bindings: {
          'native:slack': {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: 'cred-slack-win',
            identityVersion: 1,
          },
        },
        toolBindings: {},
        createAdapter: async () => ({ execute: async () => ({}) }),
      }),
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateTarget: () => null,
        deliver: async () => ({ externalId: '1700000000.123456' }),
      },
    };

    const plugins = [ghPlugin, secondSource, slackPlugin];
    const recurrence = { type: 'weekly' as const, time: '08:00', days: [1 as const] };
    const candidate = buildGenericDigestCandidate({
      config: {
        version: 1,
        workspaceMode: 'personal',
        workspaceId: null,
        sources: [
          {
            pluginId: 'github',
            binding: {
              pluginId: 'github',
              bindingKey: 'native:github',
              credentialId: 'cred-gh-win',
              identityVersion: 1,
            },
            params: { repos: ['org/app'], staleDays: 3 },
          },
          {
            pluginId: 'mock_second',
            binding: {
              pluginId: 'mock_second',
              bindingKey: 'native:mock_second',
              credentialId: 'cred-sec-win',
              identityVersion: 1,
            },
            params: {},
          },
        ],
        destination: {
          pluginId: 'slack',
          binding: {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: 'cred-slack-win',
            identityVersion: 1,
          },
          target: { channelId: 'C1' },
        },
        includeAiSummary: false,
      },
      recurrence,
      plugins,
      now: new Date('2026-12-20T00:00:00.000Z'),
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(candidate.canAutoDigest).toBe(true);
    if (!candidate.canAutoDigest) return;

    const currentDueAt = new Date('2026-12-21T01:00:00.000Z');
    const prevScheduledSentDueAt = new Date('2026-12-14T01:00:00.000Z');
    const interveningManualDueAt = new Date('2026-12-18T05:00:00.000Z');
    const interveningFailedDueAt = new Date('2026-12-19T01:00:00.000Z');

    const scheduleId = (
      await ctx.pool.query<{ id: string }>(
        `INSERT INTO schedules (
           user_id, conv_id, name, request, recurrence, services, status, next_run_at,
           kind, digest_config, digest_config_hash, digest_approved_at
         ) VALUES ($1,$2,'Weekly GH','Weekly digest',$3::jsonb,'{github,mock_second,slack}','active',$4,'digest',$5::jsonb,$6,now())
         RETURNING id`,
        [userId, convId, JSON.stringify(recurrence), currentDueAt, JSON.stringify(candidate.config), candidate.configHash],
      )
    ).rows[0]!.id;

    // Seed prior runs: scheduled sent (Dec 14), manual sent (Dec 18), scheduled failed (Dec 19)
    await ctx.pool.query(
      `INSERT INTO schedule_runs (schedule_id, schedule_version, trigger, due_at, status, delivery, delivery_started_at)
       VALUES
         ($1, 1, 'scheduled', $2, 'digest_sent', '{"externalId":"prev-sched"}'::jsonb, $2),
         ($1, 1, 'manual', $3, 'digest_sent', '{"externalId":"prev-manual"}'::jsonb, $3),
         ($1, 1, 'scheduled', $4, 'digest_failed', NULL, NULL)`,
      [scheduleId, prevScheduledSentDueAt, interveningManualDueAt, interveningFailedDueAt],
    );
    const runId = (
      await ctx.pool.query<{ id: string }>(
        `INSERT INTO schedule_runs (schedule_id, schedule_version, trigger, due_at, status)
         VALUES ($1, 1, 'scheduled', $2, 'planning')
         RETURNING id`,
        [scheduleId, currentDueAt],
      )
    ).rows[0]!.id;

    const runner = createGenericDigestRunner({
      pool: ctx.pool,
      pluginRegistry: plugins,
      // Worker clock is 9 hours late — must NOT be used for window calculations!
      now: () => new Date('2026-12-21T10:00:00.000Z'),
    });

    await runner.runGenericDigest(runId, AbortSignal.timeout(5000));

    // Both sources receive identical window anchored to scheduled due_at & last scheduled digest_sent
    expect(observedWindows).toEqual([
      {
        pluginId: 'github',
        dueAtIso: currentDueAt.toISOString(),
        prevIso: prevScheduledSentDueAt.toISOString(),
      },
      {
        pluginId: 'mock_second',
        dueAtIso: currentDueAt.toISOString(),
        prevIso: prevScheduledSentDueAt.toISOString(),
      },
    ]);
    expect(observedQueries[0]?.query).toBe(
      'is:issue created:2026-12-14T01:00:00Z..2026-12-21T00:59:59Z',
    );
    expect(observedQueries[1]?.query).toContain('created:<=2026-12-18T01:00:00Z');

    // Direct reader error aborts instead of returning partial data
    await expect(
      readGitHubDigestSections({
        adapter: {
          execute: async (_t, args) => {
            if (args.repo === 'org/bad') throw new Error('boom');
            return [];
          },
        },
        repos: ['org/ok', 'org/bad'],
        staleDays: 2,
        sinceDate: prevScheduledSentDueAt,
        dueAt: currentDueAt,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow('boom');
  });

  it('assigns issues to one scheduled window even when the worker runs late', async () => {
    // Fixture enforces real GitHub REST Search API semantics:
    // - Rejects queries with more than one created: qualifier (GitHub ignores duplicate created: bounds).
    // - Filters inclusively on the single closed range created:startIso..endIso BEFORE slicing to limit=20.
    interface MockIssue {
      number: number;
      title: string;
      createdAt: string;
    }

    const filterByQuery = (
      dataset: readonly MockIssue[],
      query: string,
      limit: number,
    ): Array<{ number: number; title: string }> => {
      if (!query.includes('is:issue') || query.includes('no:assignee')) return [];
      const createdTokens = query.match(/created:\S+/g) ?? [];
      if (createdTokens.length !== 1) {
        throw new Error(`Expected exactly 1 created: qualifier (GitHub Search API semantics), got: ${query}`);
      }
      const rangeMatch = createdTokens[0]!.match(
        /^created:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\.\.(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/,
      );
      if (!rangeMatch) {
        throw new Error(`Expected closed range created:start..end, got: ${createdTokens[0]}`);
      }
      const startMs = Date.parse(rangeMatch[1]!);
      const endMs = Date.parse(rangeMatch[2]!);
      if (startMs > endMs) {
        throw new Error(`Reversed created range would fail on GitHub API: ${createdTokens[0]}`);
      }

      return dataset
        .filter((item) => {
          const ts = Date.parse(item.createdAt);
          return ts >= startMs && ts <= endMs;
        })
        .slice(0, limit)
        .map((item) => ({ number: item.number, title: item.title }));
    };

    const window1Start = new Date('2026-12-14T01:00:00.000Z');
    const window1End = new Date('2026-12-21T01:00:00.000Z');
    const window2End = new Date('2026-12-28T01:00:00.000Z');

    // Boundary issues visible when worker runs late at 2026-12-21T10:00:00Z (and at next window)
    const boundaryDataset: MockIssue[] = [
      { number: 43, title: 'Exactly at window 2 end', createdAt: '2026-12-28T01:00:00Z' },
      { number: 42, title: '2h after window 1 due_at', createdAt: '2026-12-21T03:00:00Z' },
      { number: 41, title: 'Exactly at Dec 21 boundary', createdAt: '2026-12-21T01:00:00Z' },
      { number: 39, title: '1s before Dec 21 boundary', createdAt: '2026-12-21T00:59:59Z' },
      { number: 40, title: 'Exactly at Dec 14 start', createdAt: '2026-12-14T01:00:00Z' },
    ];

    const observedQueries: string[] = [];
    const makeAdapter = (dataset: readonly MockIssue[]) => ({
      execute: async (_tool: string, args: { repo: string; query: string; limit?: number }) => {
        if (args.query.includes('is:issue') && args.query.includes('created:')) {
          observedQueries.push(args.query);
        }
        return filterByQuery(dataset, args.query, args.limit ?? 20);
      },
    });

    // Window 1 (14 -> 21 Dec 01:00Z) run late at 2026-12-21T10:00:00Z: #39 and #40 only
    const snap1 = await readGitHubDigestSections({
      adapter: makeAdapter(boundaryDataset),
      repos: ['org/app'],
      staleDays: 2,
      sinceDate: window1Start,
      dueAt: window1End,
      signal: AbortSignal.timeout(5000),
    });
    expect(snap1.newIssues.map((i) => i.number)).toEqual([39, 40]);
    expect(snap1.newHitCap).toBe(false);

    // Window 2 (21 -> 28 Dec 01:00Z): #41 and #42 (never #39, #40, or #43)
    const snap2 = await readGitHubDigestSections({
      adapter: makeAdapter(boundaryDataset),
      repos: ['org/app'],
      staleDays: 2,
      sinceDate: window1End,
      dueAt: window2End,
      signal: AbortSignal.timeout(5000),
    });
    expect(snap2.newIssues.map((i) => i.number)).toEqual([42, 41]);
    expect(snap2.newHitCap).toBe(false);
    expect(observedQueries).toEqual([
      'is:issue created:2026-12-14T01:00:00Z..2026-12-21T00:59:59Z',
      'is:issue created:2026-12-21T01:00:00Z..2026-12-28T00:59:59Z',
    ]);

    // 21 later-window issues sorted ahead of #40 must NOT evict #40 or trigger newHitCap in window 1
    const laterIssues: MockIssue[] = Array.from({ length: 21 }, (_, idx) => ({
      number: 101 + idx,
      title: `Later window issue ${idx + 1}`,
      createdAt: `2026-12-21T0${Math.floor(idx / 3) + 2}:${String((idx % 3) * 15).padStart(2, '0')}:00Z`,
    }));
    const overflowDataset: MockIssue[] = [
      ...laterIssues,
      { number: 40, title: 'Window 1 issue', createdAt: '2026-12-14T01:00:00Z' },
    ];

    const snap1Overflow = await readGitHubDigestSections({
      adapter: makeAdapter(overflowDataset),
      repos: ['org/app'],
      staleDays: 2,
      sinceDate: window1Start,
      dueAt: window1End,
      signal: AbortSignal.timeout(5000),
    });
    expect(snap1Overflow.newIssues.map((i) => i.number)).toEqual([40]);
    expect(snap1Overflow.newHitCap).toBe(false);

    // Degenerate / empty window (sinceDate >= dueAt) must NOT send a reversed range,
    // while still reading stalePrs and unassignedIssues.
    const degenerateQueries: string[] = [];
    const degenerateSnap = await readGitHubDigestSections({
      adapter: {
        execute: async (_tool, args) => {
          degenerateQueries.push(args.query);
          if (args.query.includes('is:pr')) return [{ number: 55, title: 'Stale PR' }];
          if (args.query.includes('no:assignee')) return [{ number: 66, title: 'Unassigned' }];
          return [];
        },
      },
      repos: ['org/app'],
      staleDays: 2,
      sinceDate: window1End,
      dueAt: window1End,
      signal: AbortSignal.timeout(5000),
    });
    expect(degenerateSnap.newIssues).toEqual([]);
    expect(degenerateSnap.newHitCap).toBe(false);
    expect(degenerateSnap.stalePrs.map((i) => i.number)).toEqual([55]);
    expect(degenerateSnap.unassignedIssues.map((i) => i.number)).toEqual([66]);
    expect(degenerateQueries.some((q) => q.includes('is:issue created:'))).toBe(false);
  });
});
