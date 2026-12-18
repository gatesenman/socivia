/**
 * Tokenizer shared by keyword search and the built-in vector.
 * Latin-script text becomes lowercased words; Chinese, Japanese and Korean runs become
 * single characters plus overlapping pairs, so two-character words can be found.
 */
const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

export interface Tokens {
  words: string[];
  cjkUni: string[];
  cjkBi: string[];
}

export function tokenize(text: string): Tokens {
  const words: string[] = [];
  const cjkUni: string[] = [];
  const cjkBi: string[] = [];
  let word = '';
  let run: string[] = [];
  const flushWord = () => {
    if (word) words.push(word);
    word = '';
  };
  const flushRun = () => {
    for (let i = 0; i < run.length; i++) {
      cjkUni.push(run[i]);
      if (i + 1 < run.length) cjkBi.push(run[i] + run[i + 1]);
    }
    run = [];
  };
  for (const ch of text.toLowerCase().normalize('NFKC')) {
    if (CJK.test(ch)) {
      flushWord();
      run.push(ch);
    } else if (WORD_CHAR.test(ch)) {
      flushRun();
      word += ch;
    } else {
      flushWord();
      flushRun();
    }
  }
  flushWord();
  flushRun();
  return { words, cjkUni, cjkBi };
}

/** The token string stored in the FTS index. */
export function ftsDocument(text: string): string {
  const t = tokenize(text);
  return [...t.words, ...t.cjkUni, ...t.cjkBi].join(' ');
}

const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'or', 'is', 'are', 'in', 'on', 'for', 'my', 'me', 'i', 'it', 'do', 'what', 'how', 'with', 'at', 'be', 'you', 'your', 'this', 'that']);

/** An FTS5 query for free text: any term may match; better matches rank higher. Returns null when nothing is searchable. */
export function ftsQuery(text: string): string | null {
  const t = tokenize(text);
  const terms = new Set<string>();
  for (const w of t.words) if (w.length > 1 && !STOP.has(w)) terms.add(w);
  for (const b of t.cjkBi) terms.add(b);
  if (t.cjkBi.length === 0) for (const u of t.cjkUni) terms.add(u);
  if (terms.size === 0) for (const w of t.words) terms.add(w);
  if (terms.size === 0) return null;
  return [...terms].slice(0, 64).map((x) => `"${x.replace(/"/g, '""')}"`).join(' OR ');
}
