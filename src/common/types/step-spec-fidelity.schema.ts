import { z } from 'zod';

export const stepFidelityFindingSchema = z.object({
  severity: z.enum(['error', 'warning']),
  claim: z.string(),
  deviation: z.string(),
});

export const stepFidelityResponseSchema = z.object({
  claimCount: z.number().int().nonnegative().default(0),
  findings: z.array(stepFidelityFindingSchema),
});

export const stepFidelityResponseJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['claimCount', 'findings'],
  properties: {
    claimCount: { type: 'integer' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'claim', 'deviation'],
        properties: {
          severity: { type: 'string', enum: ['error', 'warning'] },
          claim: { type: 'string' },
          deviation: { type: 'string' },
        },
      },
    },
  },
} as const;

export type StepFidelityFinding = z.infer<typeof stepFidelityFindingSchema>;

export type StepFidelityFailureCategory = 'diff' | 'provider' | 'response';

export interface StepFidelityFailure {
  category: StepFidelityFailureCategory;
  stepIndex?: number;
  cause: string;
}

export interface StepFidelityVerificationResult {
  findingsPerStep: Map<number, StepFidelityFinding[]>;
  failures: StepFidelityFailure[];
  uncheckedStepIndices: number[];
}
