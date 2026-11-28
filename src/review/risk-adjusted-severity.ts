import type { CodeIssue, CodeIssueSeverity } from '../common/types/review.schema';
import type { RiskTier } from '../common/types/risk.schema';
import { assessRiskTier } from '../common/utils/risk-assessment';

const tierBySeverity: Record<CodeIssueSeverity, RiskTier> = { error: 'high', warning: 'medium', info: 'low' };

const severityByTier: Record<RiskTier, CodeIssueSeverity> = { high: 'error', medium: 'warning', low: 'info' };

type RiskAssessedIssue = Pick<CodeIssue, 'severity' | 'risk' | 'origin' | 'file' | 'unverified'>;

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
  return severityByTier[assessRiskTier({ impact: tierBySeverity[issue.severity], risk: issue.risk })];
};

/**
 * Format the severity label for an issue row, surfacing the risk and any
 * risk-driven demotion next to the model-reported severity.
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns Label such as `error`, `error (risk 0.9)`, or `error → warning (risk 0.5)`, or `info (unverified)`;
 * documentation issues never show risk or demotion
 */
export const formatIssueSeverityLabel = (issue: RiskAssessedIssue): string => {
  if (issue.unverified && !isDocumentationIssue(issue)) return `${issue.severity} (unverified)`;
  if (issue.risk === undefined || isDocumentationIssue(issue)) return issue.severity;
  const adjusted = deriveRiskAdjustedSeverity(issue);
  return adjusted === issue.severity
    ? `${issue.severity} (risk ${issue.risk})`
    : `${issue.severity} → ${adjusted} (risk ${issue.risk})`;
};
