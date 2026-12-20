import { appendToLogFile } from '../../common/logger/log-file-writer';
import type { StepFidelityVerificationResult } from '../../common/types/step-spec-fidelity.schema';
import { stripRepoPrefix } from '../../integrations/ai/adapters/shared-routing';
import type { AssessableStep } from '../step-spec-fidelity.service';
import type { PhaseScope } from './phase-plan';

type PhaseSatisfactionArgs = {
  scope: PhaseScope;
  repoDir: string;
  repoName: string;
  affectedRepositories: string[];
  listChangedFiles: (repoDir: string) => Promise<Set<string> | undefined>;
  verifyAll: (steps: AssessableStep[], repoDir: string) => Promise<StepFidelityVerificationResult>;
};

type UnprovenReason = 'fidelity-failures' | 'step-findings' | 'unchecked-steps';
type NotSatisfiedReason = 'unchanged-files' | UnprovenReason;

const unprovenReason = (result: StepFidelityVerificationResult): UnprovenReason | undefined => {
  if (result.failures.length > 0) return 'fidelity-failures';
  if ([...result.findingsPerStep.values()].some(findings => findings.length > 0)) return 'step-findings';
  if (result.uncheckedStepIndices.length > 0) return 'unchecked-steps';
  return undefined;
};

const logNotSatisfied = (label: string, reason: NotSatisfiedReason, checkedSteps: number): void => {
  appendToLogFile(
    'INFO',
    `implement.phase.not-satisfied label=${label} reason=${reason} checkedSteps=${checkedSteps}`,
    'implement-phase',
  );
};

const pathsInRepo = (filePaths: string[], repoName: string, affectedRepositories: string[]): string[] => {
  const otherRepos = affectedRepositories.filter(repo => repo !== repoName);
  return filePaths
    .filter(filePath => !otherRepos.some(repo => filePath.startsWith(`${repo}/`)))
    .map(filePath => stripRepoPrefix(filePath, repoName));
};

const fidelityProvesPhase = async (args: PhaseSatisfactionArgs): Promise<boolean> => {
  const { scope, repoDir } = args;
  const steps = scope.steps.map((step, index) => ({
    index, text: step.text, ...(step.intent && { intent: step.intent }),
  }));
  const reason = unprovenReason(await args.verifyAll(steps, repoDir));
  if (reason) {
    logNotSatisfied(scope.phase.label, reason, steps.length);
  }
  return reason === undefined;
};

const checkPhaseSatisfied = async (args: PhaseSatisfactionArgs): Promise<boolean> => {
  const { scope, repoDir, repoName } = args;
  if (scope.isFinal) return false;
  const filePaths = scope.phase.filePaths;
  if (!filePaths?.length) return false;
  const ownPaths = pathsInRepo(filePaths, repoName, args.affectedRepositories);
  if (ownPaths.length === 0) return false;
  const changed = await args.listChangedFiles(repoDir);
  if (!changed) return false;
  if (ownPaths.some(filePath => !changed.has(filePath))) {
    logNotSatisfied(scope.phase.label, 'unchanged-files', 0);
    return false;
  }
  return fidelityProvesPhase(args);
};

export const isPhaseSatisfied = async (args: PhaseSatisfactionArgs): Promise<boolean> => {
  try {
    return await checkPhaseSatisfied(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendToLogFile(
      'WARN', `implement.phase.satisfaction-check-failed label=${args.scope.phase.label} error=${message}`, 'implement-phase',
    );
    return false;
  }
};
