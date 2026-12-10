import type { PlanRisk } from '../../common/types/ai.schema';

export const RISK_EVIDENCE_DELEGATION_RULE_ID = 'risk-evidence-delegation-required';

const DELEGATION_INSTRUCTION = 'Use read-only sub-agents to investigate risk evidence: one per high risk, '
  + 'one shared for medium risks, and one shared for all low risks. Include call sites, consumers and tests.';

export const findMissingRiskEvidenceDelegation = (risks?: PlanRisk[], count?: number) => {
  if (!risks?.length || count !== 0) return undefined;
  return { ruleId: RISK_EVIDENCE_DELEGATION_RULE_ID, message: DELEGATION_INSTRUCTION };
};

export const withDelegationReminder = (feedback: string[]): string[] => {
  if (feedback.some(item => item.includes(RISK_EVIDENCE_DELEGATION_RULE_ID))) return feedback;
  return [...feedback, `[${RISK_EVIDENCE_DELEGATION_RULE_ID}] ${DELEGATION_INSTRUCTION}`];
};
