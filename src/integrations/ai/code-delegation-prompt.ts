import {
  CROSS_REPO_CITATION_RULE,
  EVIDENCE_REQUIREMENT_RULE,
  GRADUATED_EVIDENCE_RULE,
  reviewInstructions,
  reviewOutputSchema,
  reviewTraceGuidance,
} from './prompt-fragments';

type CodeDelegatedReviewPromptParams = {
  diff: string;
  guidelines: string[];
  figmaContextSection?: string;
  investigationReports: string;
};

const composeTraceBullet = `   - Compose callStack and stateTransition only from substantiated frames, and report each
     substantiated anomaly under issues with its file, line, and honest severity and risk.`;

const buildInvestigationBlock = (investigationReports: string): string => [
  `   Investigation reports — wf already ran the investigation for this review:\n${investigationReports}`,
  composeTraceBullet,
  `   - ${EVIDENCE_REQUIREMENT_RULE}`,
  `   - ${GRADUATED_EVIDENCE_RULE}`,
  `   - ${CROSS_REPO_CITATION_RULE}`,
].join('\n');

export const buildCodeDelegatedReviewPrompt = (
  { diff, guidelines, figmaContextSection, investigationReports }: CodeDelegatedReviewPromptParams,
): string => {
  const numberedGuidelines = guidelines.map((g, i) => `${i + 1}. ${g}`).join('\n');
  return [
    `\nCode Changes:\n\`\`\`\n${diff}\n\`\`\``,
    `\nReview Guidelines:\n${numberedGuidelines}`,
    `\n${reviewInstructions}`,
    ...(figmaContextSection ? [figmaContextSection] : []),
    reviewTraceGuidance,
    buildInvestigationBlock(investigationReports),
    `\n${reviewOutputSchema}`,
  ].join('\n');
};
