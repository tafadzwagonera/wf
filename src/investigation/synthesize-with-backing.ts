import { appendToLogFile } from '../common/logger/log-file-writer';
import { findUnbackedFindings } from './find-unbacked-findings';
import { InvestigationBlockedError, type InvestigationStage, type SynthesizeWithBackingOptions } from './investigation.types';

const violationIdPattern = /^finding \d+/;

const toUnbackedId = (message: string): string => violationIdPattern.exec(message)?.[0] ?? message;

const checkBacking = <T>(options: SynthesizeWithBackingOptions<T>, artifact: T, attemptNumber: number): string[] => {
  const violations = findUnbackedFindings({
    findings: options.findings(artifact),
    reports: options.reports,
    repoDir: options.repoDir,
  });
  appendToLogFile(
    'INFO',
    `investigation.backing.check unbacked=${violations.length} attempt=${attemptNumber}`,
    options.logContext,
  );
  return violations.map(violation => violation.message);
};

export const blockUnbackedFindings = (
  { messages, stage, logContext }: { messages: string[]; stage: InvestigationStage; logContext: string },
): never => {
  const unbackedIds = messages.map(message => toUnbackedId(message));
  appendToLogFile('ERROR', `investigation.blocked stage=${stage} unbacked=${unbackedIds.join(', ')}`, logContext);
  throw new InvestigationBlockedError({ unbackedIds, stage });
};

export const synthesizeWithBacking = async <T>(options: SynthesizeWithBackingOptions<T>): Promise<T> => {
  let feedback: string[] = [];
  for (let attemptNumber = 1; attemptNumber <= options.maxAttempts; attemptNumber += 1) {
    const artifact = await options.attempt(feedback);
    feedback = checkBacking(options, artifact, attemptNumber);
    if (feedback.length === 0) return artifact;
  }
  return blockUnbackedFindings({ messages: feedback, stage: options.stage, logContext: options.logContext });
};
