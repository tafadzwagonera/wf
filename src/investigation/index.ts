export { InvestigationService } from './investigation.service';
export { InvestigationModule } from './investigation.module';
export { InvestigationBlockedError } from './investigation.types';
export type {
  BackableFinding,
  BackingViolation,
  Claim,
  ClaimKind,
  FixedInvestigator,
  FixedInvestigatorId,
  IdentifyOptions,
  InvestigateOptions,
  InvestigationProfile,
  InvestigationReport,
  InvestigationRun,
  InvestigationStage,
  InvestigationTarget,
  ReportEvidence,
  ReportVerdict,
  RunInvestigationOptions,
  SynthesizeWithBackingOptions,
  TurnTimeouts,
} from './investigation.types';
export { renderReportsSection } from './render-reports-section';
export { findUnbackedFindings } from './find-unbacked-findings';
export { blockUnbackedFindings, synthesizeWithBacking } from './synthesize-with-backing';
export { verifyReportEvidence } from './verify-report-evidence';
export { buildPlanProfile } from './profiles/plan.profile';
export { reviewProfile } from './profiles/review.profile';
export { implementProfile } from './profiles/implement.profile';
export {
  CLI_BACKEND_CONCURRENCY,
  DEFAULT_DELEGATION_MODE,
  INVESTIGATION_CONCURRENCY,
  MAX_CLAIMS,
  MAX_REPORT_SUMMARY_CHARS,
  MAX_SYNTHESIS_ATTEMPTS,
} from './investigation.defaults';
