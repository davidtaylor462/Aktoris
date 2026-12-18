import { z } from "zod";

export const AuditEvent = z.object({
  id: z.string(),
  runId: z.string().nullable(),
  actor: z.string(),
  eventType: z.string(),
  payload: z.unknown(),
  prevHash: z.string().nullable(),
  hash: z.string(),
  timestamp: z.string(),
});
export type AuditEvent = z.infer<typeof AuditEvent>;
