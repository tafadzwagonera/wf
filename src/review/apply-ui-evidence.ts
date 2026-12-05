import * as fs from 'node:fs';
import * as path from 'node:path';
import { CodeIssue, UiEvidenceCitation } from '../common/types/review.schema';
import { VerifiedReviewEvidence } from './verify-review-evidence';

export interface ApplyUiEvidenceOptions {
  evidenceDir: string;
}

const citableEvidenceFile = /^(screenshot|snapshot)-[^/\\]+\.(png|txt)$/;

const citedFileCountsAsEvidence = (citation: UiEvidenceCitation, evidenceDir: string): boolean => {
  if (!citableEvidenceFile.test(citation.file)) return false;
  const root = path.resolve(evidenceDir);
  const target = path.resolve(root, citation.scenario, citation.file);
  return target.startsWith(root + path.sep) && fs.existsSync(target) && fs.statSync(target).isFile();
};

const keepCitableCitations = (
  issue: CodeIssue, evidenceDir: string,
): { issue: CodeIssue; droppedCount: number } => {
  if (!issue.uiEvidence?.length) return { issue, droppedCount: 0 };
  const kept = issue.uiEvidence.filter(citation => citedFileCountsAsEvidence(citation, evidenceDir));
  return {
    issue: { ...issue, uiEvidence: kept.length > 0 ? kept : undefined },
    droppedCount: issue.uiEvidence.length - kept.length,
  };
};

const buildUiEvidenceResult = (
  verified: VerifiedReviewEvidence,
  issues: CodeIssue[],
  droppedCount: number,
): VerifiedReviewEvidence => ({
  review: { ...verified.review, issues },
  droppedCount: verified.droppedCount + droppedCount,
  unverifiedIssueIndexes: verified.unverifiedIssueIndexes.filter(index => !issues[index].uiEvidence?.length),
  evidenceDemotions: verified.evidenceDemotions,
});

export const applyUiEvidence = (
  verified: VerifiedReviewEvidence, { evidenceDir }: ApplyUiEvidenceOptions,
): VerifiedReviewEvidence => {
  const results = verified.review.issues.map(issue => keepCitableCitations(issue, evidenceDir));
  const droppedCount = results.reduce((total, result) => total + result.droppedCount, 0);
  const issues = results.map(result => result.issue);
  const hasUiEvidence = issues.some((issue, index) => issue !== verified.review.issues[index]);
  return hasUiEvidence ? buildUiEvidenceResult(verified, issues, droppedCount) : verified;
};
