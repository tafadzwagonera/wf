import { ASSESSMENT_EXHAUSTED_PREFIX } from '../../common/constant';
import { ExecutionError } from '../../common/errors/app.error';
import { appendToLogFile } from '../../common/logger/log-file-writer';
import { getEnforcedFailures } from '../../integrations/ai/adapters/verification-report';
import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { ImplementerResult } from '../../agents/interfaces';

type ImplementationResult = Extract<ImplementerResult, { type: 'implementation' }>;

const listUnfinishedSteps = (result: ImplementationResult): string[] => {
  const summary = result.stepVerification;
  const unfinished = summary?.assessments.filter(
    assessment => assessment.status === 'not-done' || assessment.status === 'partially-done',
  ) ?? [];
  const steps = unfinished.map(assessment => `step ${assessment.index + 1}: ${assessment.missing}`).join('; ');
  if (unfinished.length > 0) return [`Implementation unfinished: ${steps}`];
  if (summary?.pending) return [`Implementation unfinished: ${summary.pending} pending steps`];
  return [];
};

const listUnverifiedSteps = (result: ImplementationResult): string[] => {
  const unverified = result.stepVerification?.assessments.filter(
    assessment => assessment.status === 'unverifiable' && assessment.missing?.startsWith(ASSESSMENT_EXHAUSTED_PREFIX),
  ) ?? [];
  if (unverified.length === 0) return [];
  const steps = unverified.map(assessment => `step ${assessment.index + 1}: ${assessment.missing}`).join('; ');
  return [`Implementation unverified: ${steps}`];
};

const listIncompleteChecks = (result: ImplementationResult): string[] => {
  const finalOutcomes = [...new Map(result.verificationOutcomes.map(outcome => [outcome.id, outcome])).values()];
  const failures = getEnforcedFailures(finalOutcomes);
  const skipped = finalOutcomes.filter(outcome => outcome.policy === 'enforced' && outcome.status === 'skipped');
  const checks = [...failures, ...skipped].map(outcome => outcome.id).join(', ');
  return checks ? [`Implementation verification incomplete: ${checks}`] : [];
};

const listUnappliedPlanProblems = (result: ImplementationResult): string[] => {
  if (result.hasChanges || !result.planProblems?.length) return [];
  const reasons = result.planProblems.map(problem => `step ${problem.step}: ${problem.reason}`).join('; ');
  return [`Implementation made no changes and reported plan problems — ${reasons}`];
};

const listIncompleteWork = (result: ImplementerResult | undefined): string[] =>
  result?.type === 'implementation'
    ? [
        ...listUnappliedPlanProblems(result), ...listUnfinishedSteps(result),
        ...listUnverifiedSteps(result), ...listIncompleteChecks(result),
      ]
    : [];

type CompletionGuardOptions = {
  result: ImplementerResult | undefined;
  repository?: string;
  plan?: Pick<ResolutionPlan, 'action' | 'steps'>;
  artifactPath?: string;
};

export const warnIfImplementationIncomplete = (result: ImplementerResult | undefined): string[] => {
  const warnings = listIncompleteWork(result);
  for (const warning of warnings) appendToLogFile('WARN', warning, 'implement-completion');
  return warnings;
};

export const assertImplementationAccepted = ({
  result, repository, plan, artifactPath,
}: CompletionGuardOptions): void => {
  if (!result && plan?.action !== 'investigate' && plan?.steps.length) {
    const location = `${repository ?? 'current repository'}: ${artifactPath ?? 'plan'}`;
    throw new ExecutionError(`Implementation returned no result for ${location}`);
  }
};
