import type { PlanRisk } from '../../common/types/ai.schema';
import type { CodeIssue } from '../../common/types/review.schema';
import { INVESTIGATOR_AGENT_NAME } from '../../integrations/ai/prompt-fragments';

export const RISK_EVIDENCE_DELEGATION_RULE_ID = 'risk-evidence-delegation-required';
export const REVIEW_EVIDENCE_DELEGATION_RULE_ID = 'review-evidence-delegation-required';

export const PLAN_OUTSTANDING_SUBAGENTS_RULE_ID = 'plan-outstanding-subagents';

const DELEGATION_INSTRUCTION = `Use the read-only ${INVESTIGATOR_AGENT_NAME} sub-agent to investigate risk evidence: one per high risk, `
  + 'one shared for medium risks, and one shared for all low risks. Include call sites, consumers and tests.';

const REVIEW_DELEGATION_INSTRUCTION = `Use the read-only ${INVESTIGATOR_AGENT_NAME} sub-agent to validate candidate issues: one per warning `
  + 'or error, and one per file that has info issues. Include callers, entry points and tests.';

type DelegationShortfall = { ruleId: string; message: string };

export const requiredPlanDispatches = (risks?: Pick<PlanRisk, 'severity'>[]): number => {
  const severities = (risks ?? []).map(risk => risk.severity);
  const high = severities.filter(severity => severity === 'high').length;
  const hasMedium = severities.includes('medium') ? 1 : 0;
  const hasLow = severities.includes('low') ? 1 : 0;
  return high + hasMedium + hasLow;
};

export const requiredReviewDispatches = (issues?: Pick<CodeIssue, 'severity' | 'file'>[]): number => {
  const all = issues ?? [];
  const highImpact = all.filter(issue => issue.severity === 'error' || issue.severity === 'warning').length;
  const infoFiles = new Set(all.filter(issue => issue.severity === 'info').map(issue => issue.file));
  return highImpact + infoFiles.size;
};

export const findInsufficientDelegation = (
  { ruleId, required, count, message }: { ruleId: string; required: number; count?: number; message: string }
): DelegationShortfall | undefined => {
  if (count === undefined || count >= required) return undefined;
  return { ruleId, message: `${message} (expected ${required}, saw ${count})` };
};

export const findOutstandingPlanSubAgents = (count?: number): DelegationShortfall | undefined => {
  if (!count) return undefined;
  return {
    ruleId: PLAN_OUTSTANDING_SUBAGENTS_RULE_ID,
    message: `${count} sub-agent result(s) were not awaited before the plan was returned; `
      + 'wait for them, read them, and update any risk they affect.',
  };
};

export const findMissingRiskEvidenceDelegation = (risks?: PlanRisk[], count?: number) =>
  findInsufficientDelegation({
    ruleId: RISK_EVIDENCE_DELEGATION_RULE_ID, required: requiredPlanDispatches(risks), count,
    message: DELEGATION_INSTRUCTION,
  });

export const findMissingReviewEvidenceDelegation = (issues?: CodeIssue[], count?: number) =>
  findInsufficientDelegation({
    ruleId: REVIEW_EVIDENCE_DELEGATION_RULE_ID, required: requiredReviewDispatches(issues), count,
    message: REVIEW_DELEGATION_INSTRUCTION,
  });

export const withDelegationReminder = (feedback: string[]): string[] => {
  if (feedback.some(item => item.includes(RISK_EVIDENCE_DELEGATION_RULE_ID))) return feedback;
  return [...feedback, `[${RISK_EVIDENCE_DELEGATION_RULE_ID}] ${DELEGATION_INSTRUCTION}`];
};
