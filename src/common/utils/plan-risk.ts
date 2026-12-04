import { z } from 'zod';
import { planComplexitySchema } from '../types/ai.schema';
import type { PlanRisk } from '../types/ai.schema';
import { entryPointTraceSchema, evidenceCitationSchema, formatEvidenceCitation } from '../types/review.schema';
import { riskProbabilitySchema } from '../types/risk.schema';
import type { RiskTier } from '../types/risk.schema';
import { assessRiskTier } from './risk-assessment';

const SEVERITY_PART = '(low|medium|high)';
const RISK_PART = '(?:,\\s*risk\\s+(\\S+))?';
const SEVERITY_PREFIX_PATTERN = new RegExp(`^\\[${SEVERITY_PART}${RISK_PART}]\\s+(.*)$`, 'i');

export const formatPlanRisk = (risk: PlanRisk): string => {
  const severityLabel = risk.evidenceDemotion ? `${risk.severity} \u2192 ${risk.evidenceDemotion}` : risk.severity;
  return risk.risk === undefined
    ? `[${severityLabel}] ${risk.description}`
    : `[${severityLabel}, risk ${risk.risk}] ${risk.description}`;
};

export const derivePlanRiskSeverity = (
  risk: { severity: RiskTier; risk?: number; unverified?: boolean; evidenceDemotion?: RiskTier }
): RiskTier =>
  risk.unverified ? 'low' : assessRiskTier({ impact: risk.evidenceDemotion ?? risk.severity, risk: risk.risk });

const parseRiskProbability = (value: unknown): { risk?: number } => {
  const parsed = riskProbabilitySchema.safeParse(typeof value === 'string' ? Number(value) : value);
  return parsed.success ? { risk: parsed.data } : {};
};

const parseEvidence = (value: unknown): Pick<PlanRisk, 'evidence'> => {
  const parsed = z.array(evidenceCitationSchema).safeParse(value);
  return parsed.success && parsed.data.length > 0 ? { evidence: parsed.data } : {};
};

const parseEntryPointTrace = (value: unknown): Pick<PlanRisk, 'entryPointTrace'> => {
  const parsed = entryPointTraceSchema.safeParse(value);
  return parsed.success && parsed.data.length > 0 ? { entryPointTrace: parsed.data } : {};
};

const parseEvidenceDemotion = (value: unknown): Pick<PlanRisk, 'evidenceDemotion'> => {
  const parsed = planComplexitySchema.safeParse(value);
  return parsed.success ? { evidenceDemotion: parsed.data } : {};
};

const evidenceMarker = (risk: PlanRisk): string => {
  if (risk.unverified) return ' (unverified)';
  return risk.evidenceDemotion ? ' (insufficient evidence)' : '';
};

export const formatPlanRiskWithEvidence = (risk: PlanRisk): string =>
  [
    formatPlanRisk(risk) + evidenceMarker(risk),
    ...(risk.evidence ?? []).map(citation => '  - Evidence: ' + formatEvidenceCitation(citation)),
  ].join('\n');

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

type EvidenceVerdictInput = { entryPointTrace?: unknown; unverified?: unknown; evidenceDemotion?: unknown };

type EvidenceVerdict = Pick<PlanRisk, 'entryPointTrace' | 'evidenceDemotion' | 'unverified'>;

const parseEvidenceVerdict = (value: EvidenceVerdictInput): EvidenceVerdict => ({
  ...parseEntryPointTrace(value.entryPointTrace),
  ...parseEvidenceDemotion(value.evidenceDemotion),
  ...(value.unverified === true ? { unverified: true } : {}),
});

const normalizePlanRiskObject = (
  value: EvidenceVerdictInput & { description: unknown; severity?: unknown; risk?: unknown; evidence?: unknown }
): PlanRisk => {
  const parsedSeverity = planComplexitySchema.safeParse(value.severity);
  return {
    description: String(value.description),
    severity: parsedSeverity.success ? parsedSeverity.data : 'medium',
    ...parseRiskProbability(value.risk),
    ...parseEvidence(value.evidence),
    ...parseEvidenceVerdict(value),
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
