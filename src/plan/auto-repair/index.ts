import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { TestInfraContext } from '../../common/types/detection.schema';
import type { PlanQualityViolation } from '../../common/utils/plan-quality';
import type { PlanQualityRuleId } from '../../common/utils/plan-quality-rule-ids';
import { repairMockFactoryPrefix } from './mock-factory-prefix';
import { repairNeedleSearch } from './needle-search';
import { repairVerificationAllowlist } from './verification-allowlist';

interface AutoRepairParams {
  plan: ResolutionPlan;
  violations: PlanQualityViolation[];
  testInfra: TestInfraContext | undefined;
}

interface AutoRepairResult {
  plan: ResolutionPlan;
  repairedRuleIds: PlanQualityRuleId[];
}

interface Repairer {
  ruleId: PlanQualityRuleId;
  repair: (plan: ResolutionPlan, testInfra: TestInfraContext | undefined) => ResolutionPlan;
}

const repairers: Repairer[] = [
  { ruleId: 'needle-search-required', repair: plan => repairNeedleSearch(plan) },
  { ruleId: 'verification-allowlist', repair: plan => repairVerificationAllowlist(plan) },
  { ruleId: 'mock-factory-prefix', repair: (plan, testInfra) => repairMockFactoryPrefix(plan, testInfra) },
];

export const autoRepairPlan = ({ plan, violations, testInfra }: AutoRepairParams): AutoRepairResult =>
  repairers
    .filter(({ ruleId }) => violations.some(violation => violation.ruleId === ruleId))
    .reduce<AutoRepairResult>((result, { ruleId, repair }) => {
      const repaired = repair(result.plan, testInfra);
      return repaired === result.plan
        ? result
        : { plan: repaired, repairedRuleIds: [...result.repairedRuleIds, ruleId] };
    }, { plan, repairedRuleIds: [] });
