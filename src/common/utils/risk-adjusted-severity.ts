import type { CodeIssue } from '../types/review.schema';
import type { RiskTier } from '../types/risk.schema';
import { assessRiskTier } from './risk-assessment';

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
export const deriveRiskAdjustedSeverity = (issue: RiskAssessedIssue): RiskTier => {
  if (isDocumentationIssue(issue)) return issue.severity;
  if (issue.unverified) return 'low';
  return assessRiskTier({ impact: issue.evidenceDemotion ?? issue.severity, risk: issue.risk });
};

const resolveBlockingSeverity = (issue: RiskAssessedIssue): RiskTier =>
  issue.evidenceDemotion ?? issue.severity;

/**
 * Decide whether an issue blocks approval. Only an issue whose claim holds up against the
 * investigator's evidence can block, so an unverified one never does. When evidence-demoted,
 * judged on the demoted severity. A missing risk is treated as certain (1).
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns True for a verified non-documentation high or medium issue with risk at or above the threshold
 */
export const isBlockingIssue = (issue: RiskAssessedIssue): boolean => {
  if (isDocumentationIssue(issue) || issue.unverified) return false;
  return resolveBlockingSeverity(issue) !== 'low' && (issue.risk ?? 1) >= BLOCKING_RISK_THRESHOLD;
};

/**
 * Resolve the severity shown to the user: blocking issues keep their stated severity
 * (or the evidence-demoted one), every other issue shows its risk-adjusted severity.
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns Severity displayed next to the issue in the review output
 */
export const resolveDisplayedSeverity = (issue: RiskAssessedIssue): RiskTier =>
  isBlockingIssue(issue) ? resolveBlockingSeverity(issue) : deriveRiskAdjustedSeverity(issue);

/**
 * Format the label placed before an issue row: the risk and a blocking marker. Severity
 * downgrades stay internal and show only as the row colour.
 * @param issue Issue carrying the model-reported severity and optional risk
 * @returns Label such as `[risk 0.3, blocking] `, or an empty string when there is nothing
 * to show; documentation issues never carry a label
 */
export const formatIssueLabel = (issue: RiskAssessedIssue): string => {
  if (isDocumentationIssue(issue)) return '';
  const details = [
    issue.risk === undefined ? undefined : `risk ${issue.risk}`,
    isBlockingIssue(issue) ? 'blocking' : undefined,
  ].filter(detail => detail !== undefined);
  return details.length === 0 ? '' : `[${details.join(', ')}] `;
};
