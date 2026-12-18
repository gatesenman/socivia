import crypto from 'node:crypto';

/** Sortable, URL-safe id with a prefix: mem_..., prop_..., run_... */
export function newId(prefix: string): string {
  const time = Date.now().toString(36).padStart(9, '0');
  const rand = crypto.randomBytes(8).toString('hex');
  return `${prefix}_${time}${rand}`;
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}
