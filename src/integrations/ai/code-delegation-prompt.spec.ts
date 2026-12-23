import { buildCodeDelegatedReviewPrompt } from './code-delegation-prompt';
import {
  CROSS_REPO_CITATION_RULE,
  EVIDENCE_REQUIREMENT_RULE,
  GRADUATED_EVIDENCE_RULE,
  reviewInstructions,
  reviewOutputSchema,
  reviewSubAgentGuidance,
  reviewTraceGuidance,
} from './prompt-fragments';

describe('buildCodeDelegatedReviewPrompt', () => {
  const investigationReports = '[R1] confirmed | claim: x';
  const buildPrompt = () => buildCodeDelegatedReviewPrompt({ diff: 'D', guidelines: ['G'], investigationReports });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['the investigation reports', investigationReports],
    ['the evidence requirement rule', EVIDENCE_REQUIREMENT_RULE],
    ['the graduated evidence rule', GRADUATED_EVIDENCE_RULE],
    ['the cross-repo citation rule', CROSS_REPO_CITATION_RULE],
    ['the output schema', reviewOutputSchema],
    ['the compose bullet', 'Compose callStack and stateTransition only from substantiated frames'],
    ['the review instructions', reviewInstructions],
    ['the trace guidance', reviewTraceGuidance],
    ['the diff', 'Code Changes:\n```\nD\n```'],
    ['the numbered guidelines', '1. G'],
  ])('contains %s', (_label, expected) => {
    expect(buildPrompt()).toContain(expected);
  });

  it('leaves out the sub-agent delegation instructions', () => {
    const prompt = buildPrompt();

    expect(prompt).not.toContain(reviewSubAgentGuidance);
    expect(prompt).not.toMatch(/delegation is mandatory/i);
  });

  it('places the figma section after the review instructions', () => {
    const prompt = buildCodeDelegatedReviewPrompt({
      diff: 'D', guidelines: ['G'], investigationReports, figmaContextSection: 'FIGMA-SECTION',
    });

    expect(prompt.indexOf('FIGMA-SECTION')).toBeGreaterThan(prompt.indexOf(reviewInstructions));
    expect(prompt.indexOf('FIGMA-SECTION')).toBeLessThan(prompt.indexOf(reviewTraceGuidance));
  });
});
