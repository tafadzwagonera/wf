import { z } from 'zod';

export const autopilotConfigSchema = z
  .object({
    planChat: z.enum(['exit']).default('exit'),
    pullBranch: z.boolean().default(false),
    implementSession: z.enum(['new', 'latest']).default('new'),
    reviewSession: z.enum(['new', 'latest']).default('new'),
    reviewResolution: z.enum(['model', 'exit']).default('model'),
    maxResolutionRounds: z.number().int().positive().default(3),
  })
  .strict();

export type AutopilotConfig = z.infer<typeof autopilotConfigSchema>;
export type AutopilotConfigInput = z.input<typeof autopilotConfigSchema>;
export type Autopilot = { enabled: false } | { enabled: true; config: AutopilotConfig };
