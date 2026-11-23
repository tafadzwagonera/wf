import type { RiskTier } from '../types/risk.schema';

const HIGH_SCORE_THRESHOLD = 2;
const MEDIUM_SCORE_THRESHOLD = 1;

const impactWeights: Record<RiskTier, number> = { low: 1, medium: 2, high: 3 };

/**
 * Weight an impact tier by the probability (0 to 1) that it manifests. A missing risk
 * is treated as certain (1), so risk can only lower a tier, never raise it.
 * @param params Stated impact and optional risk probability
 * @returns Tier after weighting the impact by risk
 */
export const assessRiskTier = ({ impact, risk }: { impact: RiskTier; risk?: number }): RiskTier => {
  const score = impactWeights[impact] * (risk ?? 1);
  if (score > HIGH_SCORE_THRESHOLD) return 'high';
  if (score > MEDIUM_SCORE_THRESHOLD) return 'medium';
  return 'low';
};
