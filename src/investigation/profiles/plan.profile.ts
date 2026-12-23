import type { ResolutionHistory } from '../../common/types/agent.schema';
import { headlessPipelineInstruction } from '../../integrations/ai/prompt-fragments';
import type { FixedInvestigator, InvestigationProfile } from '../investigation.types';
import { callersBrief, claimBrief, earlierRoundsBrief, reuseBrief, testsBrief } from './fixed-investigators';

const identifySystemPrompt = `${headlessPipelineInstruction}

You prepare a plan for the ticket below. List the claims about the repository that the ticket implies and that a
plan depends on. Use these kinds: "file" for a file to change or create, "callsite" for a caller affected by the
change, "reuse" for existing code that could be reused, and "risk" for something that could go wrong. Give each
claim a short id, a one-sentence statement, the files it concerns, and an empty steps list.`;

const buildFixed = ({ action, history }: { action: string; history: ResolutionHistory }): FixedInvestigator[] => {
  const base: FixedInvestigator[] = [
    { id: 'callers', brief: callersBrief },
    { id: 'tests', brief: testsBrief },
    { id: 'reuse', brief: reuseBrief },
  ];
  const hasHistory = Boolean(history.previousPlanPath || history.previousDiffPath);
  if (action !== 'fix' || !hasHistory) return base;
  return [...base, { id: 'earlier-rounds', brief: earlierRoundsBrief(history) }];
};

export const buildPlanProfile = ({
  action,
  history,
}: {
  action: string;
  history: ResolutionHistory;
}): InvestigationProfile => ({
  stage: 'plan',
  identifySystemPrompt,
  describeInput: input => `Ticket:\n${input}`,
  fixed: buildFixed({ action, history }),
  investigatorBrief: claimBrief,
});
