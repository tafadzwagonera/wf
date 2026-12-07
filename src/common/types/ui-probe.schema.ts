import { z } from 'zod';
import { MAX_UI_PROBE_SCENARIOS, MAX_UI_PROBE_STEPS } from '../constant';
import { nullableOptional } from './review.schema';

const uiProbeRouteSchema = z.string().regex(/^\/\S*$/);

export const uiProbeStepSchema = z.union([
  z.object({ action: z.literal('goto'), route: uiProbeRouteSchema }),
  z.object({ action: z.literal('click'), selector: z.string().min(1) }),
  z.object({ action: z.literal('fill'), selector: z.string().min(1), value: z.string() }),
  z.object({ action: z.literal('press'), key: z.string().min(1), selector: nullableOptional(z.string().min(1)) }),
  z.object({ action: z.literal('expectText'), text: z.string().min(1), selector: nullableOptional(z.string().min(1)) }),
  z.object({ action: z.literal('expectVisible'), selector: z.string().min(1) }),
  z.object({ action: z.literal('screenshot') }),
]);

export const uiProbeScenarioSchema = z.object({
  name: z.string().min(1).max(60),
  route: uiProbeRouteSchema,
  steps: z.array(uiProbeStepSchema).min(1).max(MAX_UI_PROBE_STEPS),
});

export const uiProbePlanSchema = z.object({
  scenarios: z.array(uiProbeScenarioSchema).max(MAX_UI_PROBE_SCENARIOS),
});

export const uiProbeDriverInputSchema = z.object({
  baseUrl: z.url(),
  scenarioTimeoutMs: z.number().int().min(1),
  dismissSelectors: z.array(z.string().min(1)).optional(),
  scenarios: z.array(uiProbeScenarioSchema.extend({ slug: z.string().min(1) })),
});

export const uiProbeStepResultSchema = z.object({
  index: z.number().int().min(0),
  action: z.string(),
  status: z.enum(['passed', 'failed', 'skipped']),
  error: nullableOptional(z.string()),
  screenshot: nullableOptional(z.string()),
  snapshot: nullableOptional(z.string()),
});

export const uiProbeScenarioResultSchema = z.object({
  name: z.string(),
  slug: z.string(),
  route: z.string(),
  status: z.enum(['passed', 'failed', 'timeout', 'error']),
  durationMs: z.number().min(0),
  steps: z.array(uiProbeStepResultSchema),
  finalScreenshot: nullableOptional(z.string()),
  finalSnapshot: nullableOptional(z.string()),
  error: nullableOptional(z.string()),
});

export type UiProbeStep = z.infer<typeof uiProbeStepSchema>;
export type UiProbeScenario = z.infer<typeof uiProbeScenarioSchema>;
export type UiProbePlan = z.infer<typeof uiProbePlanSchema>;
export type UiProbeDriverInput = z.infer<typeof uiProbeDriverInputSchema>;
export type UiProbeStepResult = z.infer<typeof uiProbeStepResultSchema>;
export type UiProbeScenarioResult = z.infer<typeof uiProbeScenarioResultSchema>;

export type UiVerificationReport = { status: 'ran'; evidenceDir: string; scenarios: UiProbeScenarioResult[] }
  | { status: 'skipped'; reason: string };

export type UiEvidencePromptInput = {
  evidenceDir: string;
  baseUrl: string;
  scenarios: UiProbeScenarioResult[];
};
