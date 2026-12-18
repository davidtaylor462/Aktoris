import { z } from "zod";

export const MemoryScope = z.enum(["agent", "thread", "run"]);
export type MemoryScope = z.infer<typeof MemoryScope>;

export const MemoryEntry = z.object({
  namespace: z.string(),
  key: z.string(),
  value: z.string(),
  updatedAt: z.string(),
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

export const ScheduleSpec = z.object({
  agent: z.string().min(1), // registered agent slug
  input: z.string(),
  cron: z.string().min(1),
  enabled: z.boolean().default(true),
  threadId: z.string().optional(),
});
export type ScheduleSpec = z.infer<typeof ScheduleSpec>;

export const Schedule = ScheduleSpec.extend({
  id: z.string(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastRunId: z.string().nullable(),
});
export type Schedule = z.infer<typeof Schedule>;
