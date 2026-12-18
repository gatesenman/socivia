import type { DB } from '../db.js';
import { getSetting, setSetting } from '../db.js';
import { newId } from '../ids.js';
import { nowIso } from '../config.js';

/** What a connection is made of inside this app. */
export type LinkRefType = 'pass' | 'partner' | 'source' | 'hook_out' | 'hook_in' | 'address';

/**
 * One connection between this app and another agent product: which product (a directory id, or
 * null for a product that is not in the directory), by which route, and the thing in this app
 * that carries it (a pass, a partner, an outside tool, a webhook, or just its email address).
 */
export interface Link {
  id: string;
  entry_id: string | null;
  name: string;
  route: string;
  ref_type: LinkRefType;
  ref_id: string;
  created_at: string;
}

const KEY = 'links';

/** The owner's list of connections. Removing one never leaves its pass or partner behind: the caller tears that down first. */
export class Links {
  constructor(private readonly db: DB) {}

  list(): Link[] {
    return getSetting<Link[]>(this.db, KEY, []);
  }

  get(id: string): Link | null {
    return this.list().find((l) => l.id === id) ?? null;
  }

  add(input: Omit<Link, 'id' | 'created_at'>): Link {
    const link: Link = { ...input, name: input.name.slice(0, 120), id: newId('link'), created_at: nowIso() };
    setSetting(this.db, KEY, [link, ...this.list()]);
    return link;
  }

  remove(id: string): Link | null {
    const all = this.list();
    const link = all.find((l) => l.id === id) ?? null;
    if (link) setSetting(this.db, KEY, all.filter((l) => l.id !== id));
    return link;
  }

  /** Forgets connections whose carrier is gone (for example a pass deleted elsewhere). */
  removeByRef(type: LinkRefType, refId: string) {
    setSetting(this.db, KEY, this.list().filter((l) => !(l.ref_type === type && l.ref_id === refId)));
  }
}
