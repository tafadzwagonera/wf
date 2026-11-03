import type { CodeIssue, CodeIssueSeverity } from '../common/types/review.schema';

const ERROR_SCORE_THRESHOLD = 2;
const WARNING_SCORE_THRESHOLD = 1;

const severityWeights: Record<CodeIssueSeverity, number> = { error: 3, warning: 2, info: 1 };

type RiskAssessedIssue = Pick<CodeIssue, 'severity' | 'risk' | 'origin' | 'file'>;

export const isDocumentationIssue = (issue: Pick<CodeIssue, 'origin' | 'file'>): boolean =>
  issue.origin === 'documentation'
  || issue.origin === 'comment-policy'
  || (issue.file?.toLowerCase().endsWith('.md') ?? false);

/**
 * Derive the severity of an issue weighted by its risk — the probability (0 to 1)
 * that the issue manifests in reality. A missing risk is treated as certain (1),
 * so risk can only lower a severity, never raise it. Documentation issues carry no
 * runtime probability, so they keep their stated severity.
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns Risk-adjusted severity used for verdicts and presentation emphasis
 */
export const deriveRiskAdjustedSeverity = (issue: RiskAssessedIssue): CodeIssueSeverity => {
  if (isDocumentationIssue(issue)) return issue.severity;
  const score = severityWeights[issue.severity] * (issue.risk ?? 1);
  if (score > ERROR_SCORE_THRESHOLD) return 'error';
  if (score > WARNING_SCORE_THRESHOLD) return 'warning';
  return 'info';
};

/**
 * Format the severity label for an issue row, surfacing the risk and any
 * risk-driven demotion next to the model-reported severity.
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns Label such as `error`, `error (risk 0.9)`, or `error → warning (risk 0.5)`;
 * documentation issues never show risk or demotion
 */
export const formatIssueSeverityLabel = (issue: RiskAssessedIssue): string => {
  if (issue.risk === undefined || isDocumentationIssue(issue)) return issue.severity;
  const adjusted = deriveRiskAdjustedSeverity(issue);
  return adjusted === issue.severity
    ? `${issue.severity} (risk ${issue.risk})`
    : `${issue.severity} → ${adjusted} (risk ${issue.risk})`;
};
