import ical from 'node-ical';
import type { DB } from '../../db.js';
import { getSetting, setSetting } from '../../db.js';
import type { SecretStore } from '../../secrets.js';
import { checkOutboundUrl, plain } from '../net.js';
import type { CalendarEvent, CalendarSource } from '../model.js';

export type { CalendarEvent, CalendarSource };

function text(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && 'val' in (v as any)) return String((v as any).val ?? '');
  return String(v);
}

/** Reads events out of iCalendar text. Exported for tests. */
export function eventsFromIcs(body: string, from: Date, to: Date): CalendarEvent[] {
  const data = ical.sync.parseICS(body);
  const out: CalendarEvent[] = [];
  for (const item of Object.values(data) as any[]) {
    if (!item || item.type !== 'VEVENT' || !item.start) continue;
    if (text(item.status).toUpperCase() === 'CANCELLED') continue;
    let instances: any[];
    try {
      instances = ical.expandRecurringEvent(item, { from, to, expandOngoing: true });
    } catch {
      continue;
    }
    for (const inst of instances) {
      const start = new Date(inst.start);
      const end = new Date(inst.end ?? inst.start);
      if (!(start < to && end >= from)) continue;
      out.push({
        title: plain(text(inst.summary) || '(no title)', 200),
        start: start.toISOString(),
        end: end.toISOString(),
        all_day: !!inst.isFullDay,
        location: item.location ? plain(text(item.location), 200) : null,
      });
    }
  }
  out.sort((a, b) => a.start.localeCompare(b.start));
  return out;
}

const SECRET = 'connector:calendar:url';

/**
 * Calendar, read only, through a private iCalendar (ICS) subscription address. Google Calendar,
 * Outlook, iCloud and Fastmail all offer one. The address works like a password, so it is kept
 * in the secret store, not in settings.
 */
export class IcsCalendar implements CalendarSource {
  constructor(private readonly db: DB, private readonly secrets: SecretStore) {}

  configured(): boolean {
    return !!this.secrets.get(SECRET);
  }

  status() {
    const url = this.secrets.get(SECRET);
    let host: string | null = null;
    try {
      host = url ? new URL(url).host : null;
    } catch {
      host = null;
    }
    return { configured: !!url, host, last_ok: getSetting<string | null>(this.db, 'connector.calendar.lastOk', null), last_error: getSetting<string | null>(this.db, 'connector.calendar.lastError', null) };
  }

  setUrl(url: string | null) {
    if (!url) {
      this.secrets.delete(SECRET);
      return;
    }
    this.secrets.set(SECRET, checkOutboundUrl(url.trim()).toString());
  }

  async eventsBetween(from: Date, to: Date): Promise<CalendarEvent[]> {
    const url = this.secrets.get(SECRET);
    if (!url) return [];
    try {
      const res = await fetch(checkOutboundUrl(url), { signal: AbortSignal.timeout(20_000), redirect: 'follow' });
      if (!res.ok) throw new Error(`The calendar address answered ${res.status}.`);
      const body = await res.text();
      if (body.length > 20_000_000) throw new Error('The calendar file is too large.');
      const events = eventsFromIcs(body, from, to);
      setSetting(this.db, 'connector.calendar.lastOk', new Date().toISOString());
      setSetting(this.db, 'connector.calendar.lastError', null);
      return events;
    } catch (e) {
      setSetting(this.db, 'connector.calendar.lastError', (e as Error).message);
      throw e;
    }
  }
}
