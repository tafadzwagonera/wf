import { z } from 'zod';

export const riskProbabilitySchema = z.number().min(0).max(1);

export const riskTierSchema = z.enum(['low', 'medium', 'high']);

export type RiskTier = z.infer<typeof riskTierSchema>;
