import { z } from 'zod';

import { buildSanitisedJsonSchema } from '../integrations/ai/schema/openai-json-schema';
import { MAX_CLAIMS } from './investigation.defaults';

export const claimSchema = z.object({
  id: z.string(),
  kind: z.enum(['risk', 'issue', 'assumption', 'file', 'callsite', 'reuse']),
  statement: z.string(),
  files: z.array(z.string()),
  steps: z.array(z.number().int().nonnegative()),
});

export const identifyReplySchema = z.object({ claims: z.array(claimSchema) });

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

export const investigatorReplySchema = investigatorReportSchema.omit({ id: true, claimId: true });

export const identifyOutputJsonSchema = buildSanitisedJsonSchema(z.toJSONSchema(identifyOutputSchema));
export const investigatorReplyJsonSchema = buildSanitisedJsonSchema(z.toJSONSchema(investigatorReplySchema));

export const toStructuredSchema = (name: string, jsonSchema: string | undefined): Record<string, unknown> => {
  if (jsonSchema === undefined) throw new Error(`investigation: ${name} JSON schema could not be built`);
  return JSON.parse(jsonSchema);
};

export const identifyStructuredSchema = toStructuredSchema('investigation_claims', identifyOutputJsonSchema);
export const investigatorReplyStructuredSchema = toStructuredSchema('investigation_report', investigatorReplyJsonSchema);
