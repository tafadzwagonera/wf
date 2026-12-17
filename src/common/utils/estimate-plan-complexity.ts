import type { PlanComplexity, PlanModelOutput, PlanRisk } from '../types/ai.schema';
import { derivePlanRiskSeverity } from './plan-risk';
import { buildWrittenPathSet } from './planned-paths';

type EstimablePlan = Pick<
  PlanModelOutput,
  'steps' | 'affectedFiles' | 'phases' | 'newRepositories' | 'affectedRepositories'
> & {
  risks?: PlanRisk[] | null;
};

const complexityRank: Record<PlanComplexity, number> = { low: 0, medium: 1, high: 2 };

const maxComplexity = (a: PlanComplexity, b: PlanComplexity): PlanComplexity =>
  complexityRank[a] >= complexityRank[b] ? a : b;

const MAX_TARGETED_WRITES_BEFORE_HIGH = 10;
const MAX_TARGETED_WRITES_FOR_LOW = 2;
const MAX_STEPS_FOR_LOW = 5;

const estimateSizeTier = (plan: EstimablePlan): PlanComplexity => {
  const targetedWrites = buildWrittenPathSet(plan.affectedFiles, plan.affectedRepositories ?? []).size;
  if (
    targetedWrites > MAX_TARGETED_WRITES_BEFORE_HIGH
    || (plan.phases?.length ?? 0) > 0
    || (plan.newRepositories?.length ?? 0) > 0
  ) {
    return 'high';
  }
  return targetedWrites <= MAX_TARGETED_WRITES_FOR_LOW && plan.steps.length <= MAX_STEPS_FOR_LOW ? 'low' : 'medium';
};

const estimateRiskTier = (plan: EstimablePlan): PlanComplexity =>
  (plan.risks ?? []).reduce<PlanComplexity>((tier, risk) => maxComplexity(tier, derivePlanRiskSeverity(risk)), 'low');

export const estimatePlanComplexity = (plan: EstimablePlan): PlanComplexity =>
  maxComplexity(estimateSizeTier(plan), estimateRiskTier(plan));
