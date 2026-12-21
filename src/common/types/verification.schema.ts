import { z } from 'zod';
import { nullableOptional } from './review.schema';

export const verificationPolicySchema = z.enum(['enforced', 'best_effort', 'override']);

export const isValidRegexPattern = (pattern: string): boolean => {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
};

export const verificationStepSchema = z.object({
  id: z.string(),
  run: z.string(),
  policy: verificationPolicySchema,
  reason: nullableOptional(z.string()),
  earlyExitPattern: nullableOptional(z.string().min(1).refine(isValidRegexPattern, {
    message: 'must be a valid regular expression',
  })),
  group: nullableOptional(z.string().min(1)),
  repo: nullableOptional(z.string()).describe(
    'Repo name this verification step applies to (must match an entry in affectedRepositories). Required whenever affectedRepositories has more than one entry.'
  ),
});

export const verificationWaiverSchema = z.object({
  id: z.string(),
  reason: z.string(),
});

export const verificationManifestSchema = z.object({
  version: z.literal(1),
  baseline: z.array(verificationStepSchema),
});

export const planVerificationConfigSchema = z.object({
  targeted: nullableOptional(z.array(verificationStepSchema)),
  waivers: nullableOptional(z.array(verificationWaiverSchema)),
});

export const verificationOutcomeSchema = z.object({
  id: z.string(),
  command: z.string(),
  policy: verificationPolicySchema,
  status: z.enum(['passed', 'failed', 'skipped', 'interrupted']),
  output: z.string().optional(),
  findingCount: z.number().int().nonnegative().optional(),
});

export type PlanVerificationConfig = z.infer<typeof planVerificationConfigSchema>;
export type VerificationManifest = z.infer<typeof verificationManifestSchema>;
export type VerificationPolicy = z.infer<typeof verificationPolicySchema>;
export type VerificationStep = z.infer<typeof verificationStepSchema>;
export type VerificationWaiver = z.infer<typeof verificationWaiverSchema>;
