import type { PlanRisk } from '../common/types/ai.schema';
import { derivePlanRiskSeverity, formatPlanRisk } from '../common/utils/plan-risk';

const PLAN_RISKS_HEADING = 'Known plan risks (context only; still report any defect you find)';
const tierRank = { high: 0, medium: 1, low: 2 };

export const formatPlanRisksSection = (
  risks: PlanRisk[] | null | undefined
): string => {
  if (!risks || risks.length === 0) return '';

  const riskLines = [...risks]
    .sort((a, b) => tierRank[derivePlanRiskSeverity(a)] - tierRank[derivePlanRiskSeverity(b)])
    .map(risk => `- ${formatPlanRisk(risk)}`);

  return PLAN_RISKS_HEADING + '\n' + riskLines.join('\n');
};
