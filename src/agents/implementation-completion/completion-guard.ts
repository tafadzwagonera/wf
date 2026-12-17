import { ExecutionError } from '../../common/errors/app.error';
import { getEnforcedFailures } from '../../integrations/ai/adapters/verification-report';
import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { ImplementerResult } from '../interfaces';

const assertAssessmentsComplete = (result: Extract<ImplementerResult, { type: 'implementation' }>): void => {
  const summary = result.stepVerification;
  const unfinished = summary?.assessments.filter(
    assessment => assessment.status === 'not-done' || assessment.status === 'partially-done',
  ) ?? [];
  const steps = unfinished.map(assessment => `step ${assessment.index + 1}: ${assessment.missing}`).join('; ');
  if (unfinished.length > 0) throw new ExecutionError(`Implementation unfinished: ${steps}`);
  if (summary?.pending) throw new ExecutionError(`Implementation unfinished: ${summary.pending} pending steps`);
};

const assertChecksComplete = (result: Extract<ImplementerResult, { type: 'implementation' }>): void => {
  const finalOutcomes = [...new Map(result.verificationOutcomes.map(outcome => [outcome.id, outcome])).values()];
  const failures = getEnforcedFailures(finalOutcomes);
  const skipped = finalOutcomes.filter(outcome => outcome.policy === 'enforced' && outcome.status === 'skipped');
  const checks = [...failures, ...skipped].map(outcome => outcome.id).join(', ');
  if (checks) throw new ExecutionError(`Implementation verification incomplete: ${checks}`);
};

type CompletionGuardOptions = {
  result: ImplementerResult | undefined;
  repository?: string;
  plan?: Pick<ResolutionPlan, 'action' | 'steps'>;
  artifactPath?: string;
};

export const assertImplementationComplete = ({
  result, repository, plan, artifactPath,
}: CompletionGuardOptions): void => {
  if (!result && plan?.action !== 'investigate' && plan?.steps.length) {
    const location = `${repository ?? 'current repository'}: ${artifactPath ?? 'plan'}`;
    throw new ExecutionError(`Implementation returned no result for ${location}`);
  }
  if (result?.type !== 'implementation') return;

  assertAssessmentsComplete(result);
  assertChecksComplete(result);
  if (result.hasChanges || !result.planProblems?.length) return;
  const reasons = result.planProblems.map(problem => `step ${problem.step}: ${problem.reason}`).join('; ');
  throw new ExecutionError(`Implementation made no changes and reported plan problems — ${reasons}`);
};
