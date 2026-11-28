// Rank a recall fact list by how many of the question's words it contains.
// The default list is newest-first, so an old fact that shares no words with
// the question was winning the budget and hiding the page the question names.

const QUERY_STOP = new Set([
  'a', 'an', 'the', 'of', 'to', 'for', 'and', 'or', 'in', 'on', 'at', 'by',
  'with', 'from', 'about', 'what', 'which', 'who', 'how', 'is', 'are', 'do',
  'does', 'we', 'our', 'page',
]);

export function queryTokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(token => token.length >= 3 && !QUERY_STOP.has(token));
}

export function tokenOverlap(fact: string, wanted: Set<string>): number {
  if (wanted.size === 0) return 0;
  const seen = new Set(queryTokens(fact));
  let score = 0;
  for (const token of wanted) if (seen.has(token)) score += 1;
  return score;
}

export function rankFactsByQuery<T extends { fact: string }>(rows: T[], query: string): T[] {
  const wanted = new Set(queryTokens(query));
  if (wanted.size === 0 || rows.length < 2) return rows;
  return rows
    .map((row, index) => ({ row, index, score: tokenOverlap(row.fact, wanted) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(item => item.row);
}
