import { z } from 'zod';
import { BRAND } from '../../shared/brand.js';

/**
 * Memory format, version 0.1 of the open protocol.
 * The same shape is used for storage, for export and import, and by the MCP server:
 * "the memory format is the protocol".
 */
export const DOMAINS = ['work', 'life', 'learning', 'relationships', 'health', 'finance', 'other'] as const;
export type Domain = (typeof DOMAINS)[number];

/** Domains that are locked by default: no AI partner or outside tool may read them until the owner unlocks them. */
export const SENSITIVE_DOMAINS: readonly Domain[] = ['health', 'finance', 'relationships'];

/**
 * Who a memory may be shown to.
 *  - private:  nobody but the owner. Never sent to any model or tool.
 *  - local:    only models that run on this computer.
 *  - partners: any AI partner or tool that holds a pass for the memory's domain.
 */
export const VISIBILITIES = ['private', 'local', 'partners'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export const SOURCE_TYPES = ['user', 'proposal', 'import', 'workflow', 'mcp', 'channel'] as const;

export const MemorySourceSchema = z.object({
  type: z.enum(SOURCE_TYPES),
  /** Free reference: a conversation id, a file name, a workflow run id. */
  ref: z.string().max(500).optional(),
  /** Which AI partner or tool suggested it, if any. */
  partner: z.string().max(200).optional(),
});

export const MemorySchema = z.object({
  id: z.string().min(1).max(100),
  content: z.string().min(1).max(20000),
  domain: z.enum(DOMAINS),
  source: MemorySourceSchema,
  created_at: z.string(),
  updated_at: z.string(),
  confidence: z.number().min(0).max(1),
  visibility: z.enum(VISIBILITIES),
  tags: z.array(z.string().max(100)).max(50),
});
export type Memory = z.infer<typeof MemorySchema>;

export const MemoryInputSchema = z.object({
  content: z.string().trim().min(1).max(20000),
  domain: z.enum(DOMAINS).default('other'),
  source: MemorySourceSchema.default({ type: 'user' }),
  confidence: z.number().min(0).max(1).default(1),
  visibility: z.enum(VISIBILITIES).default('partners'),
  tags: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
});
export type MemoryInput = z.input<typeof MemoryInputSchema>;

export const MemoryPatchSchema = z.object({
  content: z.string().trim().min(1).max(20000).optional(),
  domain: z.enum(DOMAINS).optional(),
  confidence: z.number().min(0).max(1).optional(),
  visibility: z.enum(VISIBILITIES).optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
});
export type MemoryPatch = z.infer<typeof MemoryPatchSchema>;

export const EXPORT_FORMAT = `${BRAND.protocol.id}/memory-export`;
export const EXPORT_VERSION = '0.1';

export const ExportPackageSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.string(),
  exported_at: z.string(),
  count: z.number().int().nonnegative(),
  memories: z.array(MemorySchema),
});
export type ExportPackage = z.infer<typeof ExportPackageSchema>;
