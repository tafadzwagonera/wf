import { SPEC_FILE_PATTERN } from '../common/utils/spec-file-pattern';
import { planStepDescriptions } from '../common/utils/plan-steps';
import { type RedGreenLabel, redGreenLabel } from '../common/utils/red-green-labels';
import { registerSkill } from './skill-registry';

const TDD_LABEL_RULE_ID = 'tdd-red-green-labels';
const specWritingStepPattern = new RegExp(
  String.raw`^\s*(?:(?:red|green):?\s+)?(?:write|create|add|extend|update|modify|change|edit)\s+(?:(?:a|an|the|new|failing|spec|test|file)\s+)*\x60?[\w./-]*`
  + SPEC_FILE_PATTERN.source,
  'i',
);

const labelViolation = (stepNumber: number): string =>
  `Step ${stepNumber} breaks the RED/GREEN labelling: write each spec-writing step as "RED: …" `
  + `immediately followed by "GREEN: …" for the step that implements it, `
  + `or add a verification.waivers entry with id "${TDD_LABEL_RULE_ID}"`;

const breaksLabelling = (labels: (RedGreenLabel | undefined)[], texts: string[], index: number): boolean => {
  const label = labels[index];
  if (label === 'RED') return labels[index + 1] !== 'GREEN';
  if (label === 'GREEN') return labels[index - 1] !== 'RED';
  return specWritingStepPattern.test(texts[index]);
};

const findLabelViolations = (texts: string[]): string[] => {
  const labels = texts.map(redGreenLabel);
  return texts.flatMap((_text, index) => (breaksLabelling(labels, texts, index) ? [labelViolation(index + 1)] : []));
};

registerSkill({
  id: 'test-driven-development',
  stages: ['plan', 'implement'],
  getQualityRules: () => [
    {
      ruleId: TDD_LABEL_RULE_ID,
      validate(plan) {
        if (plan.verification?.waivers?.some(waiver => waiver.id === TDD_LABEL_RULE_ID)) return [];
        return findLabelViolations(planStepDescriptions(Array.isArray(plan.steps) ? plan.steps : []));
      },
    },
  ],
});
