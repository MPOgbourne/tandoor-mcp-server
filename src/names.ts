// Pure name-matching helpers for foods and units. No I/O, so they are unit-tested
// directly (test/names.test.mjs).
//
// Why this exists: Tandoor's ingredient parser looks foods and units up with a
// case-SENSITIVE exact match and creates a record on a miss, so "garlic" lands
// next to "Garlic" and "parmesan cheese," next to "Parmesan Cheese".

export interface NamedRecord {
  id: number;
  name: string;
  plural_name?: string | null;
  numrecipe?: number;
}

// Case, surrounding whitespace and trailing punctuation are never meaningful.
export function looseKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s,.;:]+$/g, '');
}

function singular(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return token.slice(0, -3) + 'y';
  if (token.length > 4 && /(ches|shes|sses|xes|zes|oes)$/.test(token)) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

const STOP_WORDS = new Set(['of', 'the', 'a', 'an']);

// Tokens with spelling variants folded together: plurals, word order,
// "percent" vs "%", and the nonfat/fat-free family.
export function canonicalTokens(name: string): string[] {
  const text = looseKey(name)
    .replace(/\bper\s?cent\b/g, '%')
    .replace(/(\d)\s+%/g, '$1%')
    .replace(/\b(fat[\s-]?free|non[\s-]?fat|skim(med)?)\b/g, 'nonfat')
    .replace(/[^\p{L}\p{N}%\s]/gu, ' ');
  return text
    .split(/\s+/)
    .filter(token => token.length > 0 && !STOP_WORDS.has(token))
    .map(singular);
}

// Order-insensitive key: "Onion red" and "red onions" share one.
export function canonicalKey(name: string): string {
  return [...canonicalTokens(name)].sort().join(' ');
}

function bigrams(text: string): Map<string, number> {
  const grams = new Map<string, number>();
  const padded = ` ${text} `;
  for (let i = 0; i < padded.length - 1; i++) {
    const gram = padded.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) || 0) + 1);
  }
  return grams;
}

// Sørensen–Dice over character bigrams, 0..1.
export function dice(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const gramsA = bigrams(a);
  const gramsB = bigrams(b);
  let overlap = 0;
  let total = 0;
  for (const [gram, count] of gramsA) {
    total += count;
    overlap += Math.min(count, gramsB.get(gram) || 0);
  }
  for (const count of gramsB.values()) total += count;
  return (2 * overlap) / total;
}

function tokenStats(a: string[], b: string[]): { shared: number; jaccard: number; subset: boolean } {
  const setA = new Set(a);
  const setB = new Set(b);
  let shared = 0;
  for (const token of setA) if (setB.has(token)) shared++;
  const union = setA.size + setB.size - shared;
  return {
    shared,
    jaccard: union === 0 ? 0 : shared / union,
    subset: shared === Math.min(setA.size, setB.size),
  };
}

// 0..1 score of how likely two names refer to the same thing.
export function similarity(a: string, b: string): number {
  const tokensA = canonicalTokens(a);
  const tokensB = canonicalTokens(b);
  const stats = tokenStats(tokensA, tokensB);
  let score = Math.max(dice(tokensA.join(' '), tokensB.join(' ')), stats.jaccard);
  // One name wholly contained in the other ("parmesan" / "parmesan cheese").
  if (stats.shared > 0 && stats.subset) score = Math.max(score, 0.7);
  return score;
}

export interface FoodLookup {
  query: string;
  exact: NamedRecord[];
  near: (NamedRecord & { score: number })[];
}

// exact = case-insensitive match on name or plural name (ignoring trailing
// punctuation); near = everything else that plausibly means the same food.
export function lookupName(query: string, records: NamedRecord[], maxNear: number = 8, minScore: number = 0.5): FoodLookup {
  const key = looseKey(query);
  const exact: NamedRecord[] = [];
  const near: (NamedRecord & { score: number })[] = [];
  for (const record of records) {
    const names = [record.name, record.plural_name].filter((n): n is string => !!n);
    if (names.some(n => looseKey(n) === key)) {
      exact.push(slim(record));
      continue;
    }
    const score = Math.max(...names.map(n => similarity(query, n)));
    if (score >= minScore) near.push({ ...slim(record), score: Math.round(score * 100) / 100 });
  }
  near.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return { query, exact, near: near.slice(0, maxNear) };
}

function slim(record: NamedRecord): NamedRecord {
  const out: NamedRecord = { id: record.id, name: record.name };
  if (record.plural_name) out.plural_name = record.plural_name;
  if (typeof record.numrecipe === 'number') out.numrecipe = record.numrecipe;
  return out;
}

// Reasons a food name looks like a parser accident rather than a food.
export function suspiciousReasons(name: string): string[] {
  const reasons: string[] = [];
  // "2% milk" and "7-grain bread" start with a number that is not an amount.
  if (/^\s*(?:\d+(?:[.\/]\d+)?(?![\d%-])|[¼½¾⅓⅔⅛⅜⅝⅞])/.test(name)) reasons.push('starts with an amount');
  if (/[,.;:]\s*$/.test(name)) reasons.push('trailing punctuation');
  if (/\b(to (serve|taste|garnish)|for (serving|garnish))\b/i.test(name)) reasons.push('contains a serving instruction');
  if (name.trim().split(/\s+/).length > 6) reasons.push('unusually long');
  return reasons;
}

export interface DuplicateGroup {
  reason: 'same name ignoring case/punctuation' | 'same words (plural or word-order variant)' | 'similar name';
  foods: NamedRecord[];
  score?: number;
}

export interface DuplicateReport {
  total_foods: number;
  duplicate_groups: DuplicateGroup[];
  suspicious: (NamedRecord & { reasons: string[] })[];
}

export function duplicateReport(records: NamedRecord[], nearThreshold: number = 0.85): DuplicateReport {
  const groups: DuplicateGroup[] = [];

  // Pass 1: identical canonical key. Split by whether the loose key also
  // matches, purely so the report can say how confident the match is.
  const byCanonical = new Map<string, NamedRecord[]>();
  for (const record of records) {
    const key = canonicalKey(record.name);
    if (!key) continue;
    const bucket = byCanonical.get(key);
    if (bucket) bucket.push(record); else byCanonical.set(key, [record]);
  }
  for (const bucket of byCanonical.values()) {
    if (bucket.length < 2) continue;
    const sameLoose = new Set(bucket.map(r => looseKey(r.name))).size === 1;
    groups.push({
      reason: sameLoose ? 'same name ignoring case/punctuation' : 'same words (plural or word-order variant)',
      foods: bucket.map(slim),
    });
  }

  // Pass 2: close-but-not-identical names, compared one representative per
  // canonical key so a pass-1 group is not reported again pair by pair.
  const representatives = [...byCanonical.entries()].map(([key, bucket]) => ({
    key,
    tokens: key.split(' '),
    text: canonicalTokens(bucket[0].name).join(' '),
    bucket,
  }));
  for (let i = 0; i < representatives.length; i++) {
    for (let j = i + 1; j < representatives.length; j++) {
      const a = representatives[i];
      const b = representatives[j];
      const stats = tokenStats(a.tokens, b.tokens);
      const charScore = dice(a.text, b.text);
      // Either nearly the same string, or one is the other plus a qualifier
      // ("2% cottage cheese" / "cottage cheese 2% fat").
      const subsetMatch = stats.subset && stats.shared >= 2 && stats.jaccard >= 0.6;
      if (charScore >= nearThreshold || subsetMatch) {
        groups.push({
          reason: 'similar name',
          foods: [...a.bucket, ...b.bucket].map(slim),
          score: Math.round(Math.max(charScore, stats.jaccard) * 100) / 100,
        });
      }
    }
  }

  const suspicious = records
    .map(record => ({ ...slim(record), reasons: suspiciousReasons(record.name) }))
    .filter(entry => entry.reasons.length > 0);

  return { total_foods: records.length, duplicate_groups: groups, suspicious };
}
