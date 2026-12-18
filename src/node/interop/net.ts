/** Small network helpers shared by the adapters. */
import { ProviderError } from './model.js';

/** Removes markup so that text from outside reads as plain text in a prompt. */
export function plain(text: string, max = 1200): string {
  const t = text
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\./.test(h);
}

/** Outside addresses must be https; plain http is only accepted for this computer itself. */
export function checkOutboundUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('That address is not a valid URL.');
  }
  if (url.protocol === 'webcal:') url = new URL(`https:${raw.slice('webcal:'.length)}`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new Error('Only https addresses are accepted.');
  }
  return url;
}

/** One JSON call. Every failure comes back as a ProviderError in the core's own kinds. */
export async function httpJson(url: string | URL, init: RequestInit & { timeoutMs?: number }, vendor: string): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 180_000) });
  } catch (e: any) {
    throw new ProviderError(`${vendor}: could not connect (${e?.cause?.code ?? e?.name ?? 'network error'}).`, 'network');
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const msg = data?.error?.message ?? data?.error ?? text.slice(0, 300);
    const code = res.status === 401 || res.status === 403 ? 'auth' : res.status === 429 ? 'rate_limit' : res.status >= 500 ? 'server' : 'bad_request';
    throw new ProviderError(`${vendor} ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`.slice(0, 500), code);
  }
  return data;
}
