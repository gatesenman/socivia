import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanup, makeApp } from './helpers.js';

/**
 * The anti-corruption layer is a rule about who may know what. These checks read the source
 * and fail when the rule is broken, so the layer cannot quietly wear away.
 */
const root = path.resolve(__dirname, '../src');
const rel = (f: string) => path.relative(root, f).split(path.sep).join('/');

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : /\.(ts|cjs)$/.test(d.name) ? [path.join(dir, d.name)] : []));
}
const all = files(root).map((f) => ({ file: rel(f), text: fs.readFileSync(f, 'utf8') }));
const imports = (text: string): string[] => [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);

const ADAPTERS = 'node/interop/adapters/';
/** The only files outside the layer that may name an adapter: they put the app together. */
const COMPOSITION = ['node/app.ts', 'node/mcp/stdio.ts', 'node/acp/stdio.ts'];
/** Libraries that speak an outside protocol. */
const PROTOCOL_LIBS = [/^@modelcontextprotocol\//, /^@anthropic-ai\//, /^imapflow$/, /^mailparser$/, /^nodemailer$/, /^node-ical$/];
/** Words that only appear on the wire of some outside protocol. */
const WIRE = ['jsonrpc', 'chat/completions', 'agent-card', 'anthropic-version', 'x-api-key', 'tools/call', 'session/prompt', 'RUN_STARTED', 'message/send', 'getUpdates', 'x-signature-256', 'generateContent', 'protocolVersion', 'text/event-stream'];

describe('the anti-corruption layer', () => {
  it('finds the source', () => {
    expect(all.length).toBeGreaterThan(40);
    expect(all.some((f) => f.file.startsWith(ADAPTERS))).toBe(true);
  });

  it('keeps protocol libraries inside the adapters', () => {
    const bad = all.filter((f) => !f.file.startsWith(ADAPTERS)).flatMap((f) => imports(f.text).filter((i) => PROTOCOL_LIBS.some((re) => re.test(i))).map((i) => `${f.file} imports ${i}`));
    expect(bad).toEqual([]);
  });

  it('lets only the composition roots name an adapter', () => {
    const bad = all
      .filter((f) => !f.file.startsWith('node/interop/') && !COMPOSITION.includes(f.file))
      .flatMap((f) => imports(f.text).filter((i) => i.includes('interop/adapters/')).map((i) => `${f.file} imports ${i}`));
    expect(bad).toEqual([]);
  });

  it('keeps the neutral part of the layer free of adapters', () => {
    const bad = all
      .filter((f) => f.file.startsWith('node/interop/') && !f.file.startsWith(ADAPTERS))
      .flatMap((f) => imports(f.text).filter((i) => i.includes('adapters/')).map((i) => `${f.file} imports ${i}`));
    expect(bad).toEqual([]);
  });

  it('keeps wire words out of everything but the adapters', () => {
    const bad = all
      .filter((f) => f.file.startsWith('node/') && !f.file.startsWith(ADAPTERS))
      .flatMap((f) => WIRE.filter((w) => f.text.includes(w)).map((w) => `${f.file} mentions ${w}`));
    expect(bad).toEqual([]);
  });

  it('gives every outgoing adapter the same contract', async () => {
    const app = await makeApp();
    try {
      const specs = app.partners.specs();
      expect(specs.map((s) => s.protocol).sort()).toEqual(['a2a', 'command', 'http', 'manual', 'openai']);
      for (const s of specs) {
        expect(s.title.en && s.title.zh).toBeTruthy();
        expect(s.capabilities.length).toBeGreaterThan(0);
        for (const f of s.fields) expect(f.label.en && f.label.zh).toBeTruthy();
      }
      expect(app.mounts.map((m) => m.name).sort()).toEqual(app.mounts.map((m) => m.name).sort().filter((n, i, a) => a.indexOf(n) === i));
      expect(app.mounts.length).toBe(4);
    } finally {
      app.close();
      cleanup();
    }
  });
});
