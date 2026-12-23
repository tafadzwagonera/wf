import { headlessPipelineInstruction } from '../../integrations/ai/prompt-fragments';
import type { InvestigationProfile } from '../investigation.types';
import { claimBrief } from './fixed-investigators';

const identifySystemPrompt = `${headlessPipelineInstruction}

You prepare to implement the plan below. Turn its summary, steps, risks and files into claims of kind "assumption":
each states something about the repository that the plan takes for granted. Give each claim a short id, a
one-sentence statement, the files it concerns, and the step numbers it relies on in steps.`;

export const implementProfile: InvestigationProfile = {
  stage: 'implement',
  identifySystemPrompt,
  describeInput: input => `Plan:\n${input}`,
  fixed: [],
  investigatorBrief: claimBrief,
};
