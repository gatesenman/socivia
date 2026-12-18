/**
 * A small selector for "which part of this JSON is the answer", written by the owner or a recipe:
 *   result.text                         a field inside a field
 *   choices.0.message.content           a position in a list (negative counts from the end; "last" is the last one)
 *   messages[role=assistant].last.text  only the list items whose field has that value
 *   items.text                          a field of every item of a list
 */
type Step = { name: string; filter?: { field: string; value: string } };

const NAME = '[A-Za-z0-9_$-]+';
const FILTER = `\\[(${NAME}(?:\\.${NAME})*)=([^\\[\\]]{1,80})\\]`;
const STEP = new RegExp(`^(?:(${NAME})(?:${FILTER})?|${FILTER})$`);

function split(dotted: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  for (const ch of dotted) {
    if (ch === '[') depth++;
    if (ch === ']') depth = Math.max(0, depth - 1);
    if (ch === '.' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function steps(dotted: string): Step[] | null {
  const out: Step[] = [];
  for (const part of split(dotted)) {
    const m = STEP.exec(part);
    if (!m) return null;
    if (m[1]) {
      out.push({ name: m[1] });
      if (m[2]) out.push({ name: '', filter: { field: m[2], value: m[3] } });
    } else out.push({ name: '', filter: { field: m[4], value: m[5] } });
  }
  return out;
}

function walk(value: unknown, todo: Step[]): unknown {
  let cur: any = value;
  for (let i = 0; i < todo.length; i++) {
    const s = todo[i];
    if (cur == null || typeof cur !== 'object') return undefined;
    if (s.filter) {
      if (!Array.isArray(cur)) return undefined;
      const { field, value: want } = s.filter;
      cur = cur.filter((item) => String(pickPath(item, field) ?? '') === want);
    } else if (Array.isArray(cur)) {
      if (/^-?\d+$/.test(s.name)) cur = cur.at(Number(s.name));
      else if (s.name === 'last') cur = cur.at(-1);
      else if (s.name === 'first') cur = cur[0];
      else {
        // A field name on a list means that field of every item.
        const rest = todo.slice(i);
        return cur.map((item) => walk(item, rest)).filter((v) => v !== undefined).flat();
      }
    } else cur = cur[s.name];
  }
  return cur;
}

/** Reads a selector out of a parsed JSON value. Returns undefined when any step is missing. */
export function pickPath(value: unknown, dotted: string): unknown {
  const todo = steps(dotted);
  return todo ? walk(value, todo) : undefined;
}

export function checkPath(raw: unknown): string {
  const p = String(raw ?? '').trim();
  if (p && (p.length > 200 || !steps(p))) throw new Error('Write the reply field like this: result.text (names and numbers joined by dots; messages[role=assistant].last.text picks from a list).');
  return p;
}

const COMMON = ['reply', 'response', 'answer', 'output', 'text', 'message', 'content', 'result', 'choices.0.message.content', 'data.reply', 'data.text', 'data.message', 'data.output', 'message.content', 'result.text', 'result.output'];

const asText = (v: unknown): string | null => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) return v.join('\n');
  return null;
};

/** Turns whatever was found into text; for an unspecified path, tries the field names agents commonly use. */
export function replyText(parsed: unknown, dotted: string): string | null {
  if (dotted) {
    const v = pickPath(parsed, dotted);
    if (v === undefined || v === null || (Array.isArray(v) && !v.length)) return null;
    return asText(v) ?? JSON.stringify(v);
  }
  if (typeof parsed === 'string') return parsed;
  for (const p of COMMON) {
    const t = asText(pickPath(parsed, p));
    if (t !== null && t.trim()) return t;
  }
  return null;
}
