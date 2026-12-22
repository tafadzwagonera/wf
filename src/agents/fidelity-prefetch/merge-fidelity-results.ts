import type { StepFidelityVerificationResult } from '../../common/types/step-spec-fidelity.schema';

export function mergeFidelityRerun(
  prefetched: StepFidelityVerificationResult,
  rerun: StepFidelityVerificationResult,
  rerunIndices: ReadonlySet<number>,
): StepFidelityVerificationResult {
  const isKept = (index: number) => !rerunIndices.has(index);
  const keptFindings = [...prefetched.findingsPerStep].filter(([index]) => isKept(index));
  const keptFailures = prefetched.failures.filter(({ stepIndex }) => stepIndex === undefined || isKept(stepIndex));
  const keptUnchecked = prefetched.uncheckedStepIndices.filter(index => isKept(index));
  return {
    findingsPerStep: new Map([...keptFindings, ...rerun.findingsPerStep]),
    failures: [...keptFailures, ...rerun.failures],
    uncheckedStepIndices: [...keptUnchecked, ...rerun.uncheckedStepIndices],
  };
}
