import { describe, expect, it } from 'vitest';
import { parseExplicitRepos } from '../../../src/services/schedules/github-repo-selection.js';

describe('parseExplicitRepos (GitHub digest V1 single-pass syntax parser)', () => {
  it('keeps GUI as a target across list boundaries and delivery transitions', () => {
    for (const [request, name] of [
      ['Summarize GitHub repo GUI then send to Telegram', 'GUI'],
      ['Summarize repo gui via Telegram', 'gui'],
      ['Tóm tắt repo GitHub GUI gửi Telegram', 'GUI'],
    ] as const) {
      expect(parseExplicitRepos(request), request).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: [name],
      });
    }
    for (const request of [
      'Summarize GitHub repos web, GUI, and mobile then send to Telegram',
      'Tóm tắt repo web và GUI và mobile rồi gửi Telegram',
      'Summarize GitHub repos web & GUI & mobile via Telegram',
    ]) {
      expect(parseExplicitRepos(request), request).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['web', 'GUI', 'mobile'],
      });
    }
    expect(parseExplicitRepos('Summarize GitHub repos web, GUI, and forbidden then send to Telegram')).toEqual({
      kind: 'explicit',
      fullNames: [],
      shortNames: ['web', 'GUI', 'forbidden'],
    });
  });

  it('recognizes unaccented delivery phrases with a messaging destination', () => {
    expect(parseExplicitRepos('Tom tat cac repo GitHub gui Telegram')).toEqual({ kind: 'none', implicitNames: new Set() });
    for (const request of [
      'Tom tat repo web và gui Telegram',
      'Tom tat repo web, gui qua Slack',
      'Tom tat repo web và gui vao Telegram',
    ]) {
      expect(parseExplicitRepos(request), request).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['web'],
      });
    }
  });

  it('recognizes messaging destinations after gui with optional prepositions and group or channel nouns', () => {
    for (const preposition of ['', 'vao', 'qua', 'den', 'toi', 'tren', 'tai', 'cho', 'len', 've', 'sang']) {
      for (const noun of ['', 'nhom', 'kenh', 'group', 'channel']) {
        for (const service of ['Telegram', 'Slack']) {
          const delivery = ['gui', preposition, noun, service].filter(Boolean).join(' ');
          const request = `Tom tat GitHub repo web, ${delivery}`;
          expect(parseExplicitRepos(request), request).toEqual({
            kind: 'explicit',
            fullNames: [],
            shortNames: ['web'],
          });
        }
      }
    }
    for (const request of [
      'Tóm tắt GitHub repo web, gui vào nhóm Telegram',
      'Tóm tắt GitHub repo web và gui trên kênh Slack',
      'Tóm tắt GitHub repo web, gui đến nhom Telegram',
      'Tom tat GitHub repo web, gui vao nhom Telegram luc 8h hang ngay',
    ]) {
      expect(parseExplicitRepos(request), request).toEqual({ kind: 'explicit', fullNames: [], shortNames: ['web'] });
    }
    expect(parseExplicitRepos('Tom tat cac repo GitHub gui vao nhom Telegram')).toEqual({ kind: 'none', implicitNames: new Set() });
  });

  it('asks for clarification when gui starts a delivery phrase without a recognized destination', () => {
    for (const request of [
      'Tom tat GitHub repo web, gui vao nhom',
      'Tom tat GitHub repo web, gui tren',
      'Tom tat GitHub repo web và gui qua nhom unknown',
      'Tom tat GitHub repo web, gui vao GitHub',
      'Tom tat GitHub repo web, gui vao 12345',
      'Tom tat cac repo GitHub gui vao nhom',
    ]) {
      expect(parseExplicitRepos(request), request).toEqual({ kind: 'unclear' });
    }
  });

  it('keeps an explicit GUI target before an unaccented delivery phrase', () => {
    for (const [request, shortNames] of [
      ['Tom tat GitHub repo GUI gui vao nhom Telegram', ['GUI']],
      ['Tom tat GitHub repo web, GUI gui qua kenh Slack', ['web', 'GUI']],
      ['Tom tat GitHub repo web, "GUI" gui qua kenh Slack', ['web', 'GUI']],
    ] as const) {
      expect(parseExplicitRepos(request), request).toEqual({ kind: 'explicit', fullNames: [], shortNames });
    }
  });

  it('distinguishes GUI before a schedule from gui before a messaging target', () => {
    for (const suffix of ['vào 8h', 'vào lúc 08:00', 'vao 9h', 'vao luc 9h', 'trên GitHub']) {
      const request = `Tóm tắt repo web và GUI ${suffix} mỗi sáng rồi gửi Telegram`;
      expect(parseExplicitRepos(request), request).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['web', 'GUI'],
      });
    }
  });

  it('does not truncate a list at a transition word followed by another separator', () => {
    expect(parseExplicitRepos('Summarize GitHub repos web, then, and forbidden then send to Telegram')).toEqual({
      kind: 'unclear',
    });
  });

  describe('Round 12 acceptance table (A–H)', () => {
    it('A: parses daily.dev as explicit shortName', () => {
      expect(parseExplicitRepos('Summarize GitHub repos daily.dev then send to Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['daily.dev'],
      });
    });

    it('B: parses daily.dev and web as explicit shortNames', () => {
      expect(parseExplicitRepos('Summarize GitHub repos daily.dev and web then send to Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['daily.dev', 'web'],
      });
    });

    it('C: parses web and send.app as explicit shortNames', () => {
      expect(parseExplicitRepos('Summarize GitHub repos web and send.app via Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['web', 'send.app'],
      });
    });

    it('D: stops list before PR stale clause without adding pr', () => {
      expect(parseExplicitRepos('Tóm tắt GitHub repo web và PR quá 7 ngày gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['web'],
      });
    });

    it('E: stops list before daily schedule clause without adding daily', () => {
      expect(parseExplicitRepos('Summarize GitHub repo web, daily at 9am via Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['web'],
      });
    });

    it('F: parses acme/web.repo as one fullName without reopening from .repo', () => {
      expect(parseExplicitRepos('Tóm tắt GitHub repo acme/web.repo PR quá 7 ngày gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['acme/web.repo'],
        shortNames: [],
      });
    });

    it('G: preserves explicitly quoted pr alongside web', () => {
      expect(parseExplicitRepos('Tóm tắt GitHub repo web và repo "pr" gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['web', 'pr'],
      });
    });

    it('H: treats generic plural repos with schedule as none', () => {
      expect(parseExplicitRepos('Summarize my repos every morning and send to Telegram')).toEqual({
        kind: 'none',
        implicitNames: new Set(),
      });
    });
  });

  describe('unclear and malformed repository target inputs', () => {
    it.each([
      'Tóm tắt repo "web gửi Telegram',
      'Tóm tắt repo “web gửi Telegram',
      'Tóm tắt repo web và “mobile gửi Telegram',
      'Tóm tắt repo web và repo:',
      'Tóm tắt repo web và repo GitHub:',
      'Tóm tắt repo web hoặc mobile gửi Telegram',
      'Tóm tắt repo web or mobile via Telegram',
      'Tóm tắt repo web và “mobile” hoặc backend gửi Telegram',
      'Tóm tắt repo web và',
      'Tóm tắt repo web,',
    ])('returns unclear for %s', (request) => {
      expect(parseExplicitRepos(request)).toEqual({ kind: 'unclear' });
    });
  });

  describe('Task 2.1 generative invariants (168 base combinations + quotes, periods, Round 11 controls)', () => {
    const trickyNames = [
      'daily.dev',
      'weekly.tools',
      'via.api',
      'send.app',
      'web.repo',
      '.github',
      'worker.v2',
    ] as const;
    const positions = ['first', 'second'] as const;
    const connectors = [', ', ' và ', ' and '] as const;
    const forms = ['short', 'owner'] as const;
    const tails = [' rồi gửi Telegram', ' và PR quá 7 ngày gửi Telegram'] as const;

    it('parses all 168 generated combinations cleanly without losing targets or absorbing trailing clauses', () => {
      let total = 0;
      for (const name of trickyNames) {
        for (const position of positions) {
          const orderedShort = position === 'first' ? [name, 'web'] : ['web', name];
          for (const connector of connectors) {
            for (const form of forms) {
              const rendered =
                form === 'owner' ? orderedShort.map((n) => `acme/${n}`) : orderedShort;
              const expected =
                form === 'owner'
                  ? { kind: 'explicit' as const, fullNames: rendered, shortNames: [] }
                  : { kind: 'explicit' as const, fullNames: [], shortNames: rendered };

              for (const tail of tails) {
                total += 1;
                const request = `Tóm tắt GitHub repos ${rendered[0]}${connector}${rendered[1]}${tail}`;
                expect(parseExplicitRepos(request), request).toEqual(expected);
              }
            }
          }
        }
      }
      expect(total).toBe(168);
    });

    it('preserves quoted targets and strips trailing sentence periods cleanly', () => {
      for (const name of trickyNames) {
        const quotedFirst = `Tóm tắt GitHub repos "${name}" và "web".`;
        expect(parseExplicitRepos(quotedFirst), quotedFirst).toEqual({
          kind: 'explicit',
          fullNames: [],
          shortNames: [name, 'web'],
        });

        const curlySecond = `Tóm tắt GitHub repos web, “${name}” rồi gửi Telegram`;
        expect(parseExplicitRepos(curlySecond), curlySecond).toEqual({
          kind: 'explicit',
          fullNames: [],
          shortNames: ['web', name],
        });

        const periodShort = `Tóm tắt GitHub repos web, ${name}.`;
        expect(parseExplicitRepos(periodShort), periodShort).toEqual({
          kind: 'explicit',
          fullNames: [],
          shortNames: ['web', name],
        });

        const periodOwner = `Tóm tắt GitHub repos acme/web và acme/${name}. Gửi Telegram`;
        expect(parseExplicitRepos(periodOwner), periodOwner).toEqual({
          kind: 'explicit',
          fullNames: ['acme/web', `acme/${name}`],
          shortNames: [],
        });
      }
    });

    it('keeps Round 11 numeric repos, date exclusions, and service-name boundaries intact', () => {
      // Numeric repos inside target position are explicit; numeric dates outside are ignored
      expect(parseExplicitRepos('Tóm tắt repo 123 gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['123'],
      });
      expect(parseExplicitRepos('Tóm tắt repo 123/456 gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['123/456'],
        shortNames: [],
      });
      expect(parseExplicitRepos('Tóm tắt repo "123/456" gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['123/456'],
        shortNames: [],
      });
      expect(parseExplicitRepos('Tóm tắt repo GitHub 123/456 gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['123/456'],
        shortNames: [],
      });
      expect(parseExplicitRepos('Tóm tắt repo acme/ati ngày 12/12/2026 gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['acme/ati'],
        shortNames: [],
      });
      expect(parseExplicitRepos('Mỗi sáng ngày 12/12 tóm tắt GitHub gửi Slack')).toEqual({
        kind: 'none',
        implicitNames: new Set(),
      });

      // Service-name & keyword-colliding explicit targets vs multi-source clauses
      expect(parseExplicitRepos('Tóm tắt repo GitHub report gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['report'],
      });
      expect(parseExplicitRepos('Tóm tắt repo GitHub: report gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['report'],
      });
      expect(parseExplicitRepos('Tóm tắt repo GitHub daily gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['daily'],
      });
      expect(parseExplicitRepos('Tóm tắt repo pr gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['pr'],
      });
      expect(parseExplicitRepos('Tóm tắt repo ati và repo Trello gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['ati', 'Trello'],
      });
      expect(parseExplicitRepos('Tóm tắt repo ati và GitHub report rồi gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['ati', 'report'],
      });
      expect(parseExplicitRepos('Tóm tắt repo org/only-one và Trello gửi Slack')).toEqual({
        kind: 'explicit',
        fullNames: ['org/only-one'],
        shortNames: [],
      });
      expect(parseExplicitRepos('Tóm tắt repo web và slack rồi gửi Telegram')).toEqual({
        kind: 'unclear',
      });
      expect(parseExplicitRepos('Tóm tắt repo web và repo GitHub gửi Telegram')).toEqual({
        kind: 'unclear',
      });
    });
  });

  describe('Round 12 review fix regressions (Critical #1-#5, Important #6-#7)', () => {
    it('C1: standalone owner/repo enters list continuation and rejects hoặc/or ambiguity', () => {
      expect(parseExplicitRepos('Tóm tắt acme/web hoặc acme/mobile gửi Telegram')).toEqual({
        kind: 'unclear',
      });
      expect(parseExplicitRepos('Summarize acme/web or acme/mobile via Telegram')).toEqual({
        kind: 'unclear',
      });
      expect(parseExplicitRepos('Summarize acme/web and send.app via Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['acme/web'],
        shortNames: ['send.app'],
      });
      expect(parseExplicitRepos('Summarize acme/web and daily.dev then send to Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['acme/web'],
        shortNames: ['daily.dev'],
      });
      expect(parseExplicitRepos('Tóm tắt acme/web và forbidden rồi gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['acme/web'],
        shortNames: ['forbidden'],
      });
      expect(parseExplicitRepos('Tóm tắt acme/web, mobile rồi gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['acme/web'],
        shortNames: ['mobile'],
      });
    });

    it('C2: recognizes quoted standalone owner/repo and rejects unclosed quoted owner/repo', () => {
      for (const req of [
        'Tóm tắt "acme/forbidden" gửi Telegram',
        'Tóm tắt “acme/forbidden” gửi Telegram',
        'Tóm tắt `acme/forbidden` gửi Telegram',
      ]) {
        expect(parseExplicitRepos(req), req).toEqual({
          kind: 'explicit',
          fullNames: ['acme/forbidden'],
          shortNames: [],
        });
      }
      expect(parseExplicitRepos('Tóm tắt "acme/web" và "acme/mobile" gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['acme/web', 'acme/mobile'],
        shortNames: [],
      });
      expect(parseExplicitRepos('Tóm tắt acme/web và "acme/forbidden" gửi Telegram')).toEqual({
        kind: 'explicit',
        fullNames: ['acme/web', 'acme/forbidden'],
        shortNames: [],
      });
      expect(parseExplicitRepos('Tóm tắt "acme/web gửi Telegram')).toEqual({
        kind: 'unclear',
      });
    });

    it('C3: refuses greedy clause termination that would drop trailing or out-of-scope targets', () => {
      for (const req of [
        'Summarize GitHub repos web, daily, mobile then send to Telegram',
        'Summarize GitHub repos web, daily, forbidden then send to Telegram',
        'Summarize GitHub repos web, daily and mobile then send to Telegram',
        'Summarize GitHub repos web, daily and forbidden then send to Telegram',
        'Summarize GitHub repos web, weekly and send.app via Telegram',
        'Summarize GitHub repos web, send, and forbidden then send to Telegram',
        'Summarize GitHub repos web, fetch, and forbidden then send to Telegram',
        'Summarize GitHub repos web, via, and forbidden then send to Telegram',
        'Summarize GitHub repos web, every, and forbidden then send to Telegram',
        'Summarize GitHub repos web and list then send to Telegram',
        'Summarize GitHub repos web and send then send to Telegram',
        'Summarize GitHub repos web and notify then send to Telegram',
      ]) {
        expect(parseExplicitRepos(req), req).toEqual({ kind: 'unclear' });
      }
      expect(parseExplicitRepos('Summarize GitHub repos daily and web then send to Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['daily', 'web'],
      });
      expect(parseExplicitRepos('Summarize GitHub repos daily and forbidden then send to Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['daily', 'forbidden'],
      });
    });

    it('C5: separates PR/issue nouns, clock/weekday/diacritic-less schedules, chatId:, monthly, and Gmail from repo names', () => {
      for (const req of [
        'Tóm tắt GitHub repo web và issues gửi Telegram',
        'Summarize GitHub repo web and issues then send to Telegram',
        'Summarize GitHub repo web and pull-requests via Telegram',
        'Tóm tắt GitHub repo web, 09:00 gửi Telegram',
        'Summarize GitHub repo web, 9am via Telegram',
        'Tóm tắt GitHub repo web, 8h gửi Telegram',
        'Tóm tắt GitHub repo web, chatId: -100999888 gửi Telegram',
        'Summarize GitHub repo web, Mondays at 9am via Telegram',
        'Tom tat GitHub repo web, moi ngay gui Telegram',
        'Tom tat GitHub repo web, hang ngay gui Telegram',
        'Tom tat GitHub repo web, vao luc 9h gui Telegram',
        'Tóm tắt GitHub repo web và Gmail gửi Telegram',
      ]) {
        expect(parseExplicitRepos(req), req).toEqual({
          kind: 'explicit',
          fullNames: [],
          shortNames: ['web'],
        });
      }
      expect(parseExplicitRepos('Summarize GitHub repos monthly and send to Telegram')).toEqual({
        kind: 'none',
        implicitNames: new Set(),
      });
      expect(parseExplicitRepos('Summarize GitHub repos web, issues, and forbidden then send to Telegram')).toEqual({
        kind: 'unclear',
      });
    });

    it('I6: keeps singular repo pr explicit before generic English prepositions', () => {
      expect(parseExplicitRepos('Summarize GitHub repo pr for me via Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['pr'],
      });
      expect(parseExplicitRepos('Summarize GitHub repo pr with web via Telegram')).toEqual({
        kind: 'explicit',
        fullNames: [],
        shortNames: ['pr'],
      });
    });

    it('I7: rejects malformed dot-prefixed targets after repo instead of returning none', () => {
      expect(parseExplicitRepos('Tóm tắt repo ./web gửi Telegram')).toEqual({ kind: 'unclear' });
      expect(parseExplicitRepos('Tóm tắt repo ..foo gửi Telegram')).toEqual({ kind: 'unclear' });
      expect(parseExplicitRepos('Tóm tắt các repo. Gửi Telegram')).toEqual({ kind: 'none', implicitNames: new Set() });
    });
  });
});
