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
    ])('returns unclear for %s', (request) => {
      expect(parseExplicitRepos(request)).toEqual({ kind: 'unclear' });
    });
  });
});
