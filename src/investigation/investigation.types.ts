import { ExecutionError } from '../common/errors/app.error';
import type { EvidenceCitation } from '../common/types/review.schema';

export type InvestigationStage = 'plan' | 'review';

export type ClaimKind = 'risk' | 'assumption' | 'behavior';

export type Claim = {
  id: string;
  kind: ClaimKind;
  statement: string;
  files: string[];
  steps: number[];
};

export type FixedInvestigatorId = 'conventions' | 'dependencies';

export type ReportVerdict = 'confirmed' | 'refuted' | 'inconclusive';

export type ReportEvidence = { file: string; line: number; quote: string };

export type InvestigationReport = {
  id: string;
  claimId: string;
  verdict: ReportVerdict;
  summary: string;
  evidence: ReportEvidence[];
};

export type BackableFinding = { description: string; evidence?: EvidenceCitation[] | null };

export type BackingViolation = { ruleId: 'report-backing'; message: string };

export type SynthesizeWithBackingOptions<T> = {
  attempt: (feedback: string[]) => Promise<T>;
  findings: (artifact: T) => BackableFinding[];
  reports: InvestigationReport[];
  repoDir: string;
  logContext: string;
  maxAttempts: number;
  stage: InvestigationStage;
};

export class InvestigationBlockedError extends ExecutionError {
  constructor({ unbackedIds, stage }: { unbackedIds: string[]; stage: InvestigationStage }) {
    super(
      `Blocked: ${unbackedIds.length} finding(s) not backed by an investigation report: ${unbackedIds.join(', ')}\n`
      + `Re-run the stage, or set delegation: model for the ${stage} stage.`,
      { unbackedIds, stage },
    );
    this.name = 'InvestigationBlockedError';
  }
}
