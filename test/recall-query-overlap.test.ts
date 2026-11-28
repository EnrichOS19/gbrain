import { describe, expect, test } from 'bun:test';
import { queryTokens, rankFactsByQuery, tokenOverlap } from '../src/core/ops/query-overlap.ts';

describe('recall query overlap', () => {
  test('drops stop words and short tokens', () => {
    expect(queryTokens('mango design rules Friday')).toEqual(['mango', 'design', 'rules', 'friday']);
    expect(queryTokens('the of a')).toEqual([]);
  });

  test('the named page outranks an unrelated older fact', () => {
    const wanted = new Set(queryTokens('Sean login page sign-in agent os Mango Core WorkOS'));
    const stale = tokenOverlap(
      'The 2026-08-31 Team Brain semantic-lint report said it was the second consecutive report to find the prior report findings entirely unactioned.',
      wanted,
    );
    const named = tokenOverlap(
      'Mango Core sign-in uses the WorkOS login page for agent os.',
      wanted,
    );
    expect(named).toBeGreaterThan(stale);
    expect(stale).toBe(0);
  });

  test('each typed question prefers its own page over the August lint fact', () => {
    const cases = [
      ['Sean login page sign-in agent os Mango Core WorkOS', 'Mango Core sign-in uses the WorkOS login page for agent os.'],
      ['mango design rules Friday', 'Friday follows the mango design rules on every screen.'],
      ['Mango Electron desktop POS main.js MI newland call owner repo', 'Mango Electron desktop POS main.js is the MI newland call owner repo.'],
    ];
    const stale = 'The 2026-08-31 Team Brain semantic-lint report said findings were unactioned.';
    for (const [query, page] of cases) {
      const wanted = new Set(queryTokens(query));
      expect(tokenOverlap(page, wanted)).toBeGreaterThan(tokenOverlap(stale, wanted));
      const ranked = rankFactsByQuery(
        [{ fact: stale }, { fact: page }],
        query,
      );
      expect(ranked[0].fact).toBe(page);
    }
  });

  test('an empty query leaves the newest-first order alone', () => {
    const rows = [{ fact: 'older lint' }, { fact: 'newer page' }];
    expect(rankFactsByQuery(rows, 'the of a').map(row => row.fact)).toEqual(['older lint', 'newer page']);
  });
});
