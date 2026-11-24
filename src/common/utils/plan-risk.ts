import { z } from 'zod';
import { planComplexitySchema } from '../types/ai.schema';
import type { PlanRisk } from '../types/ai.schema';
import { evidenceCitationSchema, formatEvidenceCitation } from '../types/review.schema';
import { riskProbabilitySchema } from '../types/risk.schema';
import type { RiskTier } from '../types/risk.schema';
import { assessRiskTier } from './risk-assessment';

const SEVERITY_PART = '(low|medium|high)';
const RISK_PART = '(?:,\\s*risk\\s+(\\S+))?';
const SEVERITY_PREFIX_PATTERN = new RegExp(`^\\[${SEVERITY_PART}${RISK_PART}]\\s+(.*)$`, 'i');

export const formatPlanRisk = (risk: PlanRisk): string =>
  risk.risk === undefined
    ? `[${risk.severity}] ${risk.description}`
    : `[${risk.severity}, risk ${risk.risk}] ${risk.description}`;

export const derivePlanRiskSeverity = (risk: { severity: RiskTier; risk?: number }): RiskTier =>
  assessRiskTier({ impact: risk.severity, risk: risk.risk });

const parseRiskProbability = (value: unknown): { risk?: number } => {
  const parsed = riskProbabilitySchema.safeParse(typeof value === 'string' ? Number(value) : value);
  return parsed.success ? { risk: parsed.data } : {};
};

const parseEvidence = (value: unknown): Pick<PlanRisk, 'evidence'> => {
  const parsed = z.array(evidenceCitationSchema).safeParse(value);
  return parsed.success && parsed.data.length > 0 ? { evidence: parsed.data } : {};
};

export const formatPlanRiskWithEvidence = (risk: PlanRisk): string =>
  [formatPlanRisk(risk), ...(risk.evidence ?? []).map(citation => '  - Evidence: ' + formatEvidenceCitation(citation))]
    .join('\n');

export const formatPlanRisks = (risks: PlanRisk[] | null | undefined): string[] => (risks ?? []).map(formatPlanRisk);

export const parsePlanRiskLine = (line: string): PlanRisk => {
  const match = SEVERITY_PREFIX_PATTERN.exec(line);
  if (!match) {
    return { description: line, severity: 'medium' };
  }
  return {
    description: match[3],
    severity: planComplexitySchema.parse(match[1].toLowerCase()),
    ...parseRiskProbability(match[2]),
  };
};

const normalizePlanRiskObject = (value: {
  description: unknown;
  severity?: unknown;
  risk?: unknown;
  evidence?: unknown;
}): PlanRisk => {
  const parsedSeverity = planComplexitySchema.safeParse(value.severity);
  return {
    description: String(value.description),
    severity: parsedSeverity.success ? parsedSeverity.data : 'medium',
    ...parseRiskProbability(value.risk),
    ...parseEvidence(value.evidence),
  };
};

export const normalizePlanRisk = (value: unknown): PlanRisk => {
  if (typeof value === 'string') {
    return parsePlanRiskLine(value);
  }
  if (value !== null && typeof value === 'object' && 'description' in value) {
    return normalizePlanRiskObject(value);
  }
  return { description: JSON.stringify(value) ?? 'undefined', severity: 'medium' };
};

export const normalizePlanRisks = (value: unknown): PlanRisk[] | undefined =>
  Array.isArray(value) ? value.map(normalizePlanRisk) : undefined;
