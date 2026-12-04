import type { PlanComplexity, PlanRisk } from '../common/types/ai.schema';
import type { EvidenceCitation } from '../common/types/review.schema';
import { memoise, verifyCitation } from '../review/verify-review-evidence';
import type { ReadFileLines } from '../review/verify-review-evidence';

const evidenceExemptPrefixes = ['[plan-quality]', 'Unverified assumption:'];

export type VerifiedPlanRiskEvidence = { risks: PlanRisk[]; droppedCount: number; unverifiedIndexes: number[] };

type VerifiedCitations = { verified: EvidenceCitation[]; droppedCount: number };

const verifyCitations = (citations: EvidenceCitation[] | undefined, readLines: ReadFileLines): VerifiedCitations => {
  const verified = (citations ?? []).flatMap(citation => {
    const outcome = verifyCitation(citation, readLines);
    return outcome.status === 'verified' ? [outcome.citation] : [];
  });
  return { verified, droppedCount: (citations?.length ?? 0) - verified.length };
};

const requiresEvidence = (risk: PlanRisk): boolean =>
  risk.severity !== 'low' && !evidenceExemptPrefixes.some(prefix => risk.description.startsWith(prefix));

/**
 * Decide whether a risk's verified proof is strong enough for its severity.
 *
 * @param risk - Risk whose evidence and entry-point trace were already filtered to verified citations
 * @returns The lower severity to use, or nothing when the proof is sufficient
 */
export const checkGraduatedPlanRiskEvidence = (risk: PlanRisk): { demoteTo?: PlanComplexity } => {
  if (!requiresEvidence(risk)) return {};
  if (!risk.evidence?.length) return { demoteTo: 'low' };
  if (risk.severity === 'high' && !risk.entryPointTrace?.length) return { demoteTo: 'medium' };
  return {};
};

type VerifiedRisk = { risk: PlanRisk; droppedCount: number; unverified: boolean };

const applyVerdict = (risk: PlanRisk, verifiedRisk: PlanRisk): { risk: PlanRisk; unverified: boolean } => {
  const { demoteTo } = checkGraduatedPlanRiskEvidence(verifiedRisk);
  const unverified = requiresEvidence(risk) && !verifiedRisk.evidence;
  return {
    risk: {
      ...verifiedRisk,
      ...(demoteTo ? { evidenceDemotion: demoteTo } : {}),
      ...(unverified ? { unverified: true } : {}),
    },
    unverified,
  };
};

const verifyRisk = (risk: PlanRisk, readLines: ReadFileLines): VerifiedRisk => {
  const evidence = verifyCitations(risk.evidence, readLines);
  const trace = verifyCitations(risk.entryPointTrace, readLines);
  const traceIsComplete = trace.droppedCount === 0 && trace.verified.length > 0;
  const verifiedRisk: PlanRisk = {
    ...risk,
    evidence: evidence.verified.length > 0 ? evidence.verified : undefined,
    entryPointTrace: traceIsComplete ? trace.verified : undefined,
  };
  return { ...applyVerdict(risk, verifiedRisk), droppedCount: evidence.droppedCount + trace.droppedCount };
};

/**
 * Keep only plan-risk evidence whose quoted text is really on the cited line, and demote risks lacking proof.
 *
 * @param risks - Plan risks as produced by the planner
 * @param readFileLines - Returns a file's lines, or undefined when the file cannot be read
 * @returns Verified risks, how many citations were dropped, and the indexes of risks left without evidence
 */
export const verifyPlanRiskEvidence = (
  risks: PlanRisk[] | null | undefined,
  readFileLines: ReadFileLines,
): VerifiedPlanRiskEvidence => {
  const readLines = memoise(readFileLines);
  const results = (risks ?? []).map(risk => verifyRisk(risk, readLines));
  return {
    risks: results.map(result => result.risk),
    droppedCount: results.reduce((total, result) => total + result.droppedCount, 0),
    unverifiedIndexes: results.flatMap((result, index) => (result.unverified ? [index] : [])),
  };
};
