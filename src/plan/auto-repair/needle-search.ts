import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { VerificationStep } from '../../common/types/verification.schema';
import {
  BACKTICKED_TERM_PATTERN,
  NEEDLE_TARGET_SEPARATOR_PATTERN,
  SENTENCE_END_PATTERN,
  buildNeedleSearchCommand,
  isCaseInsensitiveZeroMatchCommand,
  removedTermsIn,
} from '../../common/utils/plan-quality';

const uninspectableTermPattern = /['"\\$`]/;

const renameTargetOf = (description: string): string | undefined => {
  const separator = NEEDLE_TARGET_SEPARATOR_PATTERN.exec(description);
  if (!separator) return undefined;
  return BACKTICKED_TERM_PATTERN.exec(description.slice(separator.index + separator[0].length))?.[1];
};

const isPartOfRenameTarget = (term: string, target: string | undefined): boolean =>
  target !== undefined
  && target.toLowerCase().includes(term.toLowerCase());

const nextFreeId = (usedIds: Set<string>): string => {
  let counter = 1;
  while (usedIds.has(`needle-${counter}`)) counter += 1;
  return `needle-${counter}`;
};

const buildEntries = (
  terms: string[], existing: VerificationStep[], waivers: Array<{ id: string }>
): VerificationStep[] => {
  const usedIds = new Set([...existing, ...waivers].map(entry => entry.id));
  const knownRuns = new Set(existing.map(entry => entry.run));
  return terms
    .filter(term => !uninspectableTermPattern.test(term))
    .map(term => buildNeedleSearchCommand(term))
    .filter(run => isCaseInsensitiveZeroMatchCommand(run) && !knownRuns.has(run))
    .map((run): VerificationStep => {
      const id = nextFreeId(usedIds);
      usedIds.add(id);
      return { id, run, policy: 'enforced', reason: 'Removed term must no longer appear in the repository' };
    });
};

export const repairNeedleSearch = (plan: ResolutionPlan): ResolutionPlan => {
  const existing = plan.verification?.targeted ?? [];
  const terms = [...new Set(plan.steps.flatMap(step =>
    step.description.split(SENTENCE_END_PATTERN).flatMap(sentence =>
      removedTermsIn(sentence).filter(term => !isPartOfRenameTarget(term, renameTargetOf(sentence)))
    )
  ))];
  const added = buildEntries(terms, existing, plan.verification?.waivers ?? []);
  if (added.length === 0) return plan;
  return { ...plan, verification: { ...plan.verification, targeted: [...existing, ...added] } };
};
