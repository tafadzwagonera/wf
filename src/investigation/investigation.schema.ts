import { z } from 'zod';

import { buildSanitisedJsonSchema } from '../integrations/ai/schema/openai-json-schema';
import { MAX_CLAIMS } from './investigation.defaults';

export const claimSchema = z.object({
  id: z.string(),
  kind: z.enum(['risk', 'assumption', 'behavior']),
  statement: z.string(),
  files: z.array(z.string()),
  steps: z.array(z.number().int().nonnegative()),
});

export const identifyOutputSchema = z.object({ claims: z.array(claimSchema).max(MAX_CLAIMS) });

export const reportEvidenceSchema = z.object({
  file: z.string(),
  line: z.number().int().positive(),
  quote: z.string(),
});

export const investigatorReportSchema = z.object({
  id: z.string(),
  claimId: z.string(),
  verdict: z.enum(['confirmed', 'refuted', 'inconclusive']),
  summary: z.string(),
  evidence: z.array(reportEvidenceSchema),
});

export const identifyOutputJsonSchema = buildSanitisedJsonSchema(z.toJSONSchema(identifyOutputSchema));
export const investigatorReportJsonSchema = buildSanitisedJsonSchema(z.toJSONSchema(investigatorReportSchema));
