import { z } from 'zod';
import { UiProbePlan, uiProbePlanSchema } from '../common/types/ui-probe.schema';
import { parseJsonResponse } from '../integrations/ai/ai.service';
import { buildUiProbePlanningPrompt, uiProbePlanningSystemPrompt } from '../integrations/ai/prompt-fragments';
import { StageAgentService, buildSanitisedJsonSchema } from '../integrations/ai/stage-agent.service';

const uiProbePlanJsonSchema = buildSanitisedJsonSchema(z.toJSONSchema(uiProbePlanSchema));

export interface PlanUiProbesParams {
  stageAgentService: Pick<StageAgentService, 'chatTurn'>;
  diff: string;
  guidelines: string[];
  ticketContext: string;
  repoDir: string;
  baseUrl: string;
}

export const planUiProbes = async (params: PlanUiProbesParams): Promise<UiProbePlan> => {
  const { stageAgentService, repoDir, ...promptInput } = params;
  const result = await stageAgentService.chatTurn({
    stage: 'review',
    userMessage: buildUiProbePlanningPrompt(promptInput),
    systemPrompt: uiProbePlanningSystemPrompt,
    repoDir,
    jsonSchema: uiProbePlanJsonSchema,
    responseValidator: { label: 'ui probe plan', parse: value => uiProbePlanSchema.parse(value) },
  });
  return uiProbePlanSchema.parse(parseJsonResponse(result.content));
};
