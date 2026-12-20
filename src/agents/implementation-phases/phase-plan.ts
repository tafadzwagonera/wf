import { appendToLogFile } from '../../common/logger/log-file-writer';
import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { StepVerificationSummary } from '../../common/types/step-verification.schema';
import type { ImplementerResult, PlanArtifact } from '../interfaces';

export type PlanPhase = NonNullable<ResolutionPlan['phases']>[number];
export type PhaseStep = { text: string; intent?: string | null };
type ImplementationResult = Extract<ImplementerResult, { type: 'implementation' }>;

export type PhaseScope = { phase: PlanPhase; steps: PhaseStep[]; isFinal: boolean };

const resolvePhaseSteps = (originalSteps: PhaseStep[], repoSteps: PhaseStep[], phase: PlanPhase): PhaseStep[] =>
  phase.stepIndices.flatMap(index => {
    const step = originalSteps[index];
    if (step) return repoSteps.includes(step) ? [step] : [];
    appendToLogFile('WARN', `implement.phase.index-dropped label=${phase.label} index=${index}`, 'implement-phase');
    return [];
  });

export const resolvePhaseScopes = (
  originalSteps: PhaseStep[], repoSteps: PhaseStep[], phases: PlanPhase[],
): PhaseScope[] => {
  const scopes = phases
    .map(phase => ({ phase, steps: resolvePhaseSteps(originalSteps, repoSteps, phase) }))
    .filter(scope => {
      if (scope.steps.length === 0) appendToLogFile('WARN', `implement.phase.empty label=${scope.phase.label}`, 'implement-phase');
      return scope.steps.length > 0;
    });
  return scopes.map((scope, index) => ({ ...scope, isFinal: index === scopes.length - 1 }));
};

const toPlanStep = ({ text, intent }: PhaseStep): ResolutionPlan['steps'][number] =>
  ({ description: text, ...(typeof intent === 'string' && { intent }) });

const narrowVerification = (
  plan: ResolutionPlan, scope: PhaseScope,
): ResolutionPlan['verification'] => {
  if (scope.isFinal || !plan.verification) return plan.verification;
  const commands = scope.phase.verifyAfter ?? [];
  const targeted = (plan.verification.targeted ?? []).filter(check => commands.includes(check.run));
  for (const command of commands) {
    if (!targeted.some(check => check.run === command)) {
      appendToLogFile('WARN', `implement.phase.checkpoint-unmatched label=${scope.phase.label} command=${command}`, 'implement-phase');
    }
  }
  return { ...plan.verification, targeted };
};

export const narrowPlanToPhase = (planArtifact: PlanArtifact, scope: PhaseScope): PlanArtifact => ({
  ...planArtifact,
  plan: {
    ...planArtifact.plan,
    steps: scope.steps.map(step => toPlanStep(step)),
    phases: [{ ...scope.phase, stepIndices: scope.steps.map((_, index) => index) }],
    verification: narrowVerification(planArtifact.plan, scope),
  },
});

const sumOf = (summaries: StepVerificationSummary[], key: Exclude<keyof StepVerificationSummary, 'assessments'>): number =>
  summaries.reduce((total, summary) => total + summary[key], 0);

const mergeStepVerification = (results: ImplementationResult[]): StepVerificationSummary | undefined => {
  const summaries = results.flatMap(result => result.stepVerification ?? []);
  if (summaries.length === 0) return undefined;
  return {
    assessments: summaries.flatMap(summary => summary.assessments),
    rounds: Math.max(...summaries.map(summary => summary.rounds)),
    done: sumOf(summaries, 'done'),
    pending: sumOf(summaries, 'pending'),
    unverifiable: sumOf(summaries, 'unverifiable'),
    suppressed: sumOf(summaries, 'suppressed'),
  };
};

export const mergePhaseResults = (
  previous: ImplementationResult[], last: ImplementationResult,
): ImplementationResult => {
  const results = [...previous, last];
  const stepVerification = mergeStepVerification(results);
  return {
    ...last,
    ...(stepVerification && { stepVerification }),
    hasChanges: results.some(result => result.hasChanges),
    verificationOutcomes: results.flatMap(result => result.verificationOutcomes),
    planProblems: results.flatMap(result => result.planProblems ?? []),
    passCount: results.reduce((total, result) => total + (result.passCount ?? 0), 0),
  };
};

export const buildSkippedPhaseResult = (previous: ImplementationResult): ImplementationResult => {
  const { stepVerification: _stepVerification, ...rest } = previous;
  return { ...rest, hasChanges: false, verificationOutcomes: [], planProblems: [], passCount: 0 };
};

export const formatPhaseFailure = (
  options: { phase: PlanPhase; cause: string; finished: string[]; planPath: string; repoName?: string },
): string => {
  const finished = options.finished.length ? options.finished.join(', ') : 'none';
  const repoFlag = options.repoName ? ` -r ${options.repoName}` : '';
  return `Phase "${options.phase.label}" did not finish: ${options.cause}. Finished phases: ${finished}. `
    + `Fix the problem and re-run \`wf issue:implement ${options.planPath}${repoFlag}\` to resume; `
    + 'finished edits stay in the tree and re-running repeats earlier phases unless they are already satisfied.';
};
