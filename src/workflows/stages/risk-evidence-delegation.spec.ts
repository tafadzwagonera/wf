import type { CodeIssue } from '../../common/types/review.schema';
import type { PlanRisk } from '../../common/types/ai.schema';
import { INVESTIGATOR_AGENT_NAME } from '../../integrations/ai/prompt-fragments';
import {
  findInsufficientDelegation,
  findMissingReviewEvidenceDelegation,
  findMissingRiskEvidenceDelegation,
  findOutstandingPlanSubAgents,
  PLAN_OUTSTANDING_SUBAGENTS_RULE_ID,
  requiredPlanDispatches,
  requiredReviewDispatches,
  RISK_EVIDENCE_DELEGATION_RULE_ID,
} from './risk-evidence-delegation';

const createMockRisk = (severity: PlanRisk['severity']): PlanRisk => ({ severity }) as PlanRisk;

describe('requiredPlanDispatches', () => {
  it.each([
    ['no risks', [], 0],
    ['two high risks', ['high', 'high'], 2],
    ['high plus medium', ['high', 'medium', 'medium'], 2],
    ['high, medium and low', ['high', 'medium', 'low', 'low'], 3],
    ['only low risks', ['low', 'low'], 1],
  ] as const)('%s', (_label, severities, expected) => {
    expect(requiredPlanDispatches(severities.map(createMockRisk))).toBe(expected);
  });

  it('returns zero when risks are undefined', () => {
    expect(requiredPlanDispatches(undefined)).toBe(0);
  });
});

describe('requiredReviewDispatches', () => {
  it('counts one per warning or error plus one per distinct file with info issues', () => {
    const issues = [
      { severity: 'error', file: 'a.ts' },
      { severity: 'warning', file: 'a.ts' },
      { severity: 'info', file: 'b.ts' },
      { severity: 'info', file: 'b.ts' },
      { severity: 'info', file: 'c.ts' },
    ] as const;
    expect(requiredReviewDispatches([...issues])).toBe(4);
  });

  it('returns zero when there are no issues', () => {
    expect(requiredReviewDispatches([])).toBe(0);
  });
});

describe('findInsufficientDelegation', () => {
  const base = { ruleId: 'rule-x', required: 3, message: 'Dispatch more.' };

  it('reports a shortfall with expected and seen counts', () => {
    const result = findInsufficientDelegation({ ...base, count: 1 });
    expect(result?.ruleId).toBe('rule-x');
    expect(result?.message).toContain('expected 3, saw 1');
    expect(result?.message).toContain('Dispatch more.');
  });

  it('accepts a count at or above the requirement', () => {
    expect(findInsufficientDelegation({ ...base, count: 3 })).toBeUndefined();
  });

  it('skips the check when the count is undefined', () => {
    expect(findInsufficientDelegation({ ...base, count: undefined })).toBeUndefined();
  });

  it('requires nothing when zero dispatches are required', () => {
    expect(findInsufficientDelegation({ ...base, required: 0, count: 0 })).toBeUndefined();
  });
});

describe('findMissingRiskEvidenceDelegation', () => {
  it('reports a short but non-zero count with the plan rule id', () => {
    const risks = ['high', 'high'].map(createMockRisk);
    const result = findMissingRiskEvidenceDelegation(risks, 1);
    expect(result?.ruleId).toBe(RISK_EVIDENCE_DELEGATION_RULE_ID);
    expect(result?.message).toContain('expected 2, saw 1');
  });

  it('skips the check for an undefined count', () => {
    expect(findMissingRiskEvidenceDelegation([createMockRisk('high')], undefined)).toBeUndefined();
  });

  it('passes when there are no risks', () => {
    expect(findMissingRiskEvidenceDelegation([], 0)).toBeUndefined();
  });
});

describe('findOutstandingPlanSubAgents', () => {
  it.each([undefined, 0])('returns undefined for %s', count => {
    expect(findOutstandingPlanSubAgents(count)).toBeUndefined();
  });

  it('returns a blocking violation naming the outstanding count', () => {
    const result = findOutstandingPlanSubAgents(2);

    expect(result?.ruleId).toBe(PLAN_OUTSTANDING_SUBAGENTS_RULE_ID);
    expect(PLAN_OUTSTANDING_SUBAGENTS_RULE_ID).toBe('plan-outstanding-subagents');
    expect(result?.message).toContain('2 sub-agent result(s)');
    expect(result?.message).toContain('not awaited');
  });
});

describe('retry instructions', () => {
  it.each([
    ['plan', findMissingRiskEvidenceDelegation([createMockRisk('high')], 0)],
    ['review', findMissingReviewEvidenceDelegation([{ severity: 'warning', file: 'a.ts' } as CodeIssue], 0)],
  ])('names the counted %s investigator profile', (_label, shortfall) => {
    expect(shortfall?.message).toContain(INVESTIGATOR_AGENT_NAME);
  });
});
