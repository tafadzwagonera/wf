import { mergeFidelityRerun } from './merge-fidelity-results';
import type { StepFidelityVerificationResult } from '../../common/types/step-spec-fidelity.schema';

const prefetched: StepFidelityVerificationResult = {
  findingsPerStep: new Map([
    [0, [{ severity: 'error', claim: 'a0', deviation: 'old-a0' }]],
    [1, [{ severity: 'error', claim: 'a1', deviation: 'old-a1' }]],
    [2, []],
  ]),
  failures: [
    { category: 'provider', stepIndex: 1, cause: 'old-step-1' },
    { category: 'provider', stepIndex: 2, cause: 'old-step-2' },
    { category: 'diff', cause: 'old-global' },
  ],
  uncheckedStepIndices: [1, 2],
};

const rerun: StepFidelityVerificationResult = {
  findingsPerStep: new Map([[1, [{ severity: 'warning', claim: 'b1', deviation: 'new-b1' }]]]),
  failures: [{ category: 'response', stepIndex: 1, cause: 'new-step-1' }],
  uncheckedStepIndices: [1],
};

const rerunIndices = new Set([1]);

const toComparable = (result: StepFidelityVerificationResult) => ({
  ...result,
  findingsPerStep: [...result.findingsPerStep.entries()],
});

describe('mergeFidelityRerun', () => {
  it('takes findings for rerun indices from the rerun', () => {
    const merged = mergeFidelityRerun(prefetched, rerun, rerunIndices);

    expect(merged.findingsPerStep.get(1)).toEqual([{ severity: 'warning', claim: 'b1', deviation: 'new-b1' }]);
  });

  it('keeps prefetched findings for indices that were not rerun', () => {
    const merged = mergeFidelityRerun(prefetched, rerun, rerunIndices);

    expect(merged.findingsPerStep.get(0)).toEqual([{ severity: 'error', claim: 'a0', deviation: 'old-a0' }]);
    expect(merged.findingsPerStep.get(2)).toEqual([]);
    expect([...merged.findingsPerStep.keys()].toSorted((a, b) => a - b)).toEqual([0, 1, 2]);
  });

  it('drops prefetched failures for rerun indices', () => {
    const merged = mergeFidelityRerun(prefetched, rerun, rerunIndices);

    expect(merged.failures.map(failure => failure.cause)).not.toContain('old-step-1');
    expect(merged.failures.map(failure => failure.cause)).toContain('old-step-2');
  });

  it('keeps failures without a step index and appends rerun failures', () => {
    const merged = mergeFidelityRerun(prefetched, rerun, rerunIndices);

    expect(merged.failures).toEqual([
      { category: 'provider', stepIndex: 2, cause: 'old-step-2' },
      { category: 'diff', cause: 'old-global' },
      { category: 'response', stepIndex: 1, cause: 'new-step-1' },
    ]);
  });

  it('drops prefetched unchecked indices for rerun steps and adds the rerun unchecked ones', () => {
    const rerunWithUnchecked = { ...rerun, uncheckedStepIndices: [] };
    const cleared = mergeFidelityRerun(prefetched, rerunWithUnchecked, rerunIndices);
    const readded = mergeFidelityRerun(prefetched, rerun, rerunIndices);

    expect(cleared.uncheckedStepIndices).toEqual([2]);
    expect(readded.uncheckedStepIndices).toEqual([2, 1]);
  });

  it('does not mutate either input', () => {
    const prefetchedSnapshot = structuredClone(prefetched);
    const rerunSnapshot = structuredClone(rerun);

    const merged = mergeFidelityRerun(prefetched, rerun, rerunIndices);

    expect(toComparable(prefetched)).toEqual(toComparable(prefetchedSnapshot));
    expect(toComparable(rerun)).toEqual(toComparable(rerunSnapshot));
    expect(merged.findingsPerStep).not.toBe(prefetched.findingsPerStep);
    expect(merged.failures).not.toBe(prefetched.failures);
    expect(merged.uncheckedStepIndices).not.toBe(prefetched.uncheckedStepIndices);
  });
});
