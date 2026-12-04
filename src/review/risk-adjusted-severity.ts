import type { CodeIssue, CodeIssueSeverity } from '../common/types/review.schema';
import type { RiskTier } from '../common/types/risk.schema';
import { assessRiskTier } from '../common/utils/risk-assessment';

const tierBySeverity: Record<CodeIssueSeverity, RiskTier> = { error: 'high', warning: 'medium', info: 'low' };

const severityByTier: Record<RiskTier, CodeIssueSeverity> = { high: 'error', medium: 'warning', low: 'info' };

export const BLOCKING_RISK_THRESHOLD = 0.2;

type RiskAssessedIssue = Pick<CodeIssue, 'severity' | 'risk' | 'origin' | 'file' | 'unverified' | 'evidenceDemotion'>;

export const isDocumentationIssue = (issue: Pick<CodeIssue, 'origin' | 'file'>): boolean =>
  issue.origin === 'documentation'
  || issue.origin === 'comment-policy'
  || (issue.file?.toLowerCase().endsWith('.md') ?? false);

/**
 * Derive the severity of an issue weighted by its risk — the probability (0 to 1)
 * that a real user of the live system encounters the issue, given how often the
 * triggering input or state occurs in production, how many users reach it, and
 * whether guards, gating or config make it rare or unreachable. A missing risk is
 * treated as certain (1), so risk can only lower a severity, never raise it.
 * Documentation issues carry no runtime probability, so they keep their stated severity.
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns Risk-adjusted severity used for verdicts and presentation emphasis
 */
export const deriveRiskAdjustedSeverity = (issue: RiskAssessedIssue): CodeIssueSeverity => {
  if (isDocumentationIssue(issue)) return issue.severity;
  if (issue.unverified) return 'info';
  const effectiveSeverity = issue.evidenceDemotion ?? issue.severity;
  return severityByTier[assessRiskTier({ impact: tierBySeverity[effectiveSeverity], risk: issue.risk })];
};

const resolveBlockingSeverity = (issue: RiskAssessedIssue): CodeIssueSeverity =>
  issue.unverified ? issue.severity : (issue.evidenceDemotion ?? issue.severity);

/**
 * Decide whether an issue blocks approval. When unverified, judged on the original severity.
 * When evidence-demoted, judged on the demoted severity. A missing risk is treated as certain (1).
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns True for a non-documentation warning or error with risk at or above the threshold
 */
export const isBlockingIssue = (issue: RiskAssessedIssue): boolean => {
  if (isDocumentationIssue(issue)) return false;
  return resolveBlockingSeverity(issue) !== 'info' && (issue.risk ?? 1) >= BLOCKING_RISK_THRESHOLD;
};

/**
 * Resolve the severity shown to the user: blocking issues keep their stated severity
 * (or the evidence-demoted one), every other issue shows its risk-adjusted severity.
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns Severity displayed next to the issue in the review output
 */
export const resolveDisplayedSeverity = (issue: RiskAssessedIssue): CodeIssueSeverity =>
  isBlockingIssue(issue) ? resolveBlockingSeverity(issue) : deriveRiskAdjustedSeverity(issue);

const getDemotionReason = (issue: RiskAssessedIssue): string | undefined => {
  if (issue.unverified) return 'unverified';
  if (issue.evidenceDemotion) return 'insufficient evidence';
  return undefined;
};

/**
 * Format the severity label for an issue row, surfacing the risk and any
 * demotion (unverified or evidence-based) next to the model-reported severity.
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns Label such as `error`, `error (risk 0.9)`, `error → warning (risk 0.5)`,
 * `warning → info (unverified, risk 0.5, blocking)`, `error → info (insufficient evidence, risk 0.5)`;
 * documentation issues never show risk or demotion
 */
export const formatIssueSeverityLabel = (issue: RiskAssessedIssue): string => {
  if (isDocumentationIssue(issue)) return issue.severity;
  const adjusted = deriveRiskAdjustedSeverity(issue);
  const blockingMarker = isBlockingIssue(issue) && adjusted === 'info' ? 'blocking' : undefined;
  const demotionReason = getDemotionReason(issue);
  const details = [
    demotionReason,
    issue.risk === undefined ? undefined : `risk ${issue.risk}`,
    blockingMarker,
  ].filter(detail => detail !== undefined);
  const head = adjusted === issue.severity ? issue.severity : `${issue.severity} → ${adjusted}`;
  return details.length === 0 ? head : `${head} (${details.join(', ')})`;
};
