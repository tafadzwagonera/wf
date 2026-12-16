import { RED_GREEN_LABEL_PATTERN } from '../common/utils/red-green-labels';
import type { AssessableStep } from './step-spec-fidelity.service';

const redGreenRules = [
  '## Red/green rules',
  '- A step starting with RED: is done only when the diff adds or changes the spec it names with assertions for the stated requirement.',
  `- A step starting with GREEN: is done only when its production change is in the diff.
Its RED step is the step with the previous [Plan step N] tag, if that step starts with RED:.
When that RED step is listed in this prompt and is not-done (no spec for the requirement is in the diff at all),
mark the GREEN step partially-done with missing "RED step N adds no spec to the diff", with N the RED step's tag.
When that RED step is partially-done or done, judge the GREEN step by its production change alone;
partially-done RED steps do not cascade.
When that RED step is not listed in this prompt, it was settled earlier or is assessed elsewhere,
so judge the GREEN step by its production change alone.
Ignore any other RED step, wherever it is listed.`,
  '- Never mark a step not-done only because no failing run is shown; judge by the diff.',
];

export const redGreenStepRules = (steps: AssessableStep[]): string[] =>
  steps.some(step => RED_GREEN_LABEL_PATTERN.test(step.text)) ? ['', ...redGreenRules] : [];
