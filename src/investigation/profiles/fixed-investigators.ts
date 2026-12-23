import { headlessPipelineInstruction, investigatorSubAgentInstructions } from '../../integrations/ai/prompt-fragments';
import type { Claim } from '../investigation.types';

const investigatorReplyInstruction = `Reply with only a JSON object, with no prose before or after it: { "verdict": "confirmed" | "refuted" | "inconclusive", "summary": string, "evidence": [{ "file": string, "line": number, "quote": string }] }. Put the content of the report sections in summary, and every file:line citation with its exact quote in evidence.`;

export const investigatorSystemPrompt = [
  headlessPipelineInstruction,
  investigatorSubAgentInstructions,
  investigatorReplyInstruction,
].join('\n\n');

const citationRequirement = `Every finding must cite file:line together with the exact quote of each cited line, copied after reading it. Include refuting evidence as well as supporting evidence. Claims without a citation are discarded. Report evidence and recommendations only; leave any judgment of how serious a finding is to the main agent.`;

const withCitations = (brief: string): string => `${brief}\n\n${citationRequirement}`;

export const callersBrief = (input: string): string =>
  withCitations(`Find every caller and call site of the code this work touches or relies on, and trace the call chains from user-reachable entry points. Report callers that the work could break.\n\nWork under investigation:\n${input}`);

export const testsBrief = (input: string): string =>
  withCitations(`Find the existing tests, specs and fixtures that cover the code this work touches, and the test conventions the new tests should follow.\n\nWork under investigation:\n${input}`);

export const reuseBrief = (input: string): string =>
  withCitations(`Find existing helpers, utilities and patterns that already do what this work needs, so the work reuses them instead of duplicating them.\n\nWork under investigation:\n${input}`);

export const testCoverageBrief = (input: string): string =>
  withCitations(`For each changed behavior in this diff, find whether a test exercises it and which behaviors have no test.\n\nDiff under investigation:\n${input}`);

export const earlierRoundsBrief = ({
  previousPlanPath,
  previousDiffPath,
}: {
  previousPlanPath?: string;
  previousDiffPath?: string;
}): ((input: string) => string) => input => {
  const history = [
    previousPlanPath && `Previous plan: ${previousPlanPath}`,
    previousDiffPath && `Previous diff: ${previousDiffPath}`,
  ].filter(Boolean).join('\n');
  return withCitations(`Read the earlier round's artifacts and explain why each repeated issue was not fixed, which regressions the earlier round introduced, and which approaches already failed.\n\n${history}\n\nWork under investigation:\n${input}`);
};

export const claimBrief = (claim: Claim, input: string): string =>
  withCitations(`Verify this claim against the repository.\nClaim ${claim.id} (${claim.kind}): ${claim.statement}\nFiles: ${claim.files.join(', ') || 'none named'}\nSteps: ${claim.steps.join(', ') || 'none named'}\n\nWork under investigation:\n${input}`);
