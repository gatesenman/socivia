/**
 * The ONE place that holds the product's name and wording.
 * Everything else in the code base uses the neutral name "homenode".
 * To rename the product, change this file only (the UI reads it through /api/brand).
 */
export const BRAND = {
  /** Product name shown in the window title, the UI, the Telegram bot and the MCP server. */
  name: 'Socivia',
  /** How to say it. */
  pronunciation: 'so-SIV-ee-a',
  slogan: { zh: '每个人，都是一个文明。', en: 'Every person, a civilization.' },
  /** The open protocol is deliberately not named after the product. */
  protocol: { zh: '一生协议', en: 'Lifelong Protocol', id: 'lifelong-protocol' },
  version: '0.12.0',
} as const;

export type Brand = typeof BRAND;
