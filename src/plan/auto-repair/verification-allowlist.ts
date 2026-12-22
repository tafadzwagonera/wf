import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { VerificationStep } from '../../common/types/verification.schema';

const BARE_EXISTENCE_CHECK_PATTERN = /^test -f ([\w./@+-]+)$/;

const wrapExistenceCheck = (entry: VerificationStep): VerificationStep => {
  const match = BARE_EXISTENCE_CHECK_PATTERN.exec(entry.run.trim());
  return match ? { ...entry, run: `bash -c 'test -f ${match[1]}'` } : entry;
};

export const repairVerificationAllowlist = (plan: ResolutionPlan): ResolutionPlan => {
  const targeted = plan.verification?.targeted;
  if (!targeted) return plan;
  const repaired = targeted.map(entry => wrapExistenceCheck(entry));
  if (repaired.every((entry, index) => entry === targeted[index])) return plan;
  return { ...plan, verification: { ...plan.verification, targeted: repaired } };
};
