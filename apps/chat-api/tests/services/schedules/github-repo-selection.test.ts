import { describe, expect, it } from 'vitest';
import { parseExplicitRepos } from '../../../src/services/schedules/github-repo-selection.js';

describe('parseExplicitRepos (GitHub digest V1 single-pass syntax parser)', () => {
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
});
