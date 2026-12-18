import { checkOutboundUrl } from './net.js';
import type { ProbeHit, ProbeTarget } from './adapter.js';

/** One way of looking at an address. Adapters supply these; the detector knows no protocol itself. */
export type Probe = (target: ProbeTarget) => Promise<ProbeHit | null>;

export interface Detection {
  /** What the owner pasted, as the detector read it. */
  kind: 'address' | 'email' | 'command' | 'unknown';
  /** Routes that fit, best first. The owner still chooses and still presses Save. */
  hits: ProbeHit[];
  /** Plain words when nothing could be looked at. */
  problem?: string;
}

const EMAIL = /^[^\s@<>"']{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;

/** Splits a command line the way a shell would for plain words and quotes; nothing is expanded and nothing is run. */
export function splitCommand(line: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let any = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      any = true;
    } else if (ch === '\\' && i + 1 < line.length) {
      cur += line[++i];
      any = true;
    } else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur);
      cur = '';
      any = false;
    } else cur += ch;
  }
  if (quote) return null;
  if (cur || any) out.push(cur);
  return out;
}

const order = { sure: 0, likely: 1, fallback: 2 } as const;

/**
 * "Paste what you have": looks at an address, an email address or a command line and says which
 * routes fit. For an address it asks each adapter's probe, side by side, with a short wait and
 * without following redirects. A probe sends nothing from the vault; a key the owner typed for
 * the look goes only to the host they typed. A command line is read, never run.
 */
export class Detector {
  constructor(
    private readonly probes: Probe[],
    private readonly opts: { timeoutMs?: number } = {},
  ) {}

  async detect(input: string, key: string | null = null): Promise<Detection> {
    const text = input.trim();
    if (!text) return { kind: 'unknown', hits: [], problem: 'Paste an address, an email address or a command.' };
    if (text.length > 2000) return { kind: 'unknown', hits: [], problem: 'That is too long to be an address or a command.' };

    if (EMAIL.test(text)) return { kind: 'email', hits: [{ route: 'email', confidence: 'sure', config: { address: text } }] };

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      let url: URL;
      try {
        url = checkOutboundUrl(text);
      } catch (e) {
        return { kind: 'address', hits: [], problem: (e as Error).message };
      }
      if (url.username || url.password) return { kind: 'address', hits: [], problem: 'Leave the name and password out of the address; a key goes in its own field.' };
      const target: ProbeTarget = { url, key: key || null, timeoutMs: this.opts.timeoutMs ?? 6000 };
      const found = await Promise.all(this.probes.map((p) => p(target).catch(() => null)));
      const hits = found.filter((h): h is ProbeHit => !!h).sort((a, b) => order[a.confidence] - order[b.confidence]);
      // Whatever it is, its own HTTP interface can always be described by hand.
      hits.push({ route: 'http', confidence: 'fallback', config: { url: url.toString() } });
      return { kind: 'address', hits };
    }

    const argv = splitCommand(text);
    if (!argv || !argv.length) return { kind: 'unknown', hits: [], problem: 'A quote in that command is not closed.' };
    if (argv.some((a) => a.length > 500) || argv.length > 40) return { kind: 'unknown', hits: [], problem: 'That command is too long.' };
    const hits: ProbeHit[] = [];
    const looksLikeTools = argv.some((a) => /(^|[^a-z])mcp([^a-z]|$)/i.test(a)) || /^(npx|uvx|bunx|pipx)$/.test(argv[0]);
    const asTools: ProbeHit = { route: 'source', confidence: 'likely', config: { command: argv } };
    const asAgent: ProbeHit = { route: 'command', confidence: 'likely', config: { argv: argv.includes('{prompt}') ? argv : [...argv, '{prompt}'] } };
    hits.push(...(looksLikeTools ? [asTools, asAgent] : [asAgent, asTools]));
    return { kind: 'command', hits };
  }
}
