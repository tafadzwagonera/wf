import { headlessPipelineInstruction, reviewScopeRule } from '../../integrations/ai/prompt-fragments';
import type { InvestigationProfile } from '../investigation.types';
import { callersBrief, claimBrief, testCoverageBrief } from './fixed-investigators';

const identifySystemPrompt = `${headlessPipelineInstruction}

${reviewScopeRule}

You review the diff below. List candidate warning and error issues in the diff as claims of kind "issue". Give each
claim a short id, a one-sentence statement, the files it concerns, and an empty steps list.`;

export const reviewProfile: InvestigationProfile = {
  stage: 'review',
  identifySystemPrompt,
  describeInput: input => `Diff:\n${input}`,
  fixed: [
    { id: 'callers', brief: callersBrief },
    { id: 'test-coverage', brief: testCoverageBrief },
  ],
  investigatorBrief: claimBrief,
};
