import { ExecutionError } from '../common/errors/app.error';
import type { AIRequest } from '../common/types/ai.schema';
import type { WfBackendMode } from '../common/types/config.schema';
import type { EvidenceCitation } from '../common/types/review.schema';

export type InvestigationStage = 'plan' | 'review' | 'implement';

export type ClaimKind = 'risk' | 'issue' | 'assumption' | 'file' | 'callsite' | 'reuse';

export type Claim = {
  id: string;
  kind: ClaimKind;
  statement: string;
  files: string[];
  steps: number[];
};

export type FixedInvestigatorId = 'callers' | 'tests' | 'reuse' | 'earlier-rounds' | 'test-coverage';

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

export type TurnTimeouts = AIRequest['turnTimeouts'];

export type InvestigationTarget = { backend: WfBackendMode } & (
  | { providerOverride?: undefined; modelOverride?: string }
  | { providerOverride: 'anthropic' | 'openai'; modelOverride: string }
);

export type FixedInvestigator = { id: FixedInvestigatorId; brief(input: string): string };

export type InvestigationProfile = {
  stage: InvestigationStage;
  identifySystemPrompt: string;
  describeInput(input: string): string;
  fixed: FixedInvestigator[];
  investigatorBrief(claim: Claim, input: string): string;
};

export type IdentifyOptions = {
  profile: InvestigationProfile;
  input: string;
  target: InvestigationTarget;
  repoDir: string;
  logContext: string;
  turnTimeouts?: TurnTimeouts;
};

export type InvestigateOptions = IdentifyOptions & {
  claims: Claim[];
  concurrency?: number;
  fixedReports?: InvestigationReport[];
};

export type RunInvestigationOptions = IdentifyOptions & { concurrency?: number };

export type InvestigationRun = { claims: Claim[]; reports: InvestigationReport[] };
