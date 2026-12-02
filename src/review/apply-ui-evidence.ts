import * as fs from 'fs';
import * as path from 'path';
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

export const applyUiEvidence = (
  verified: VerifiedReviewEvidence, { evidenceDir }: ApplyUiEvidenceOptions,
): VerifiedReviewEvidence => {
  const results = verified.review.issues.map(issue => keepCitableCitations(issue, evidenceDir));
  const droppedCount = results.reduce((total, result) => total + result.droppedCount, 0);
  const issues = results.map(result => result.issue);
  const unverifiedIssueIndexes = verified.unverifiedIssueIndexes.filter(index => !issues[index].uiEvidence?.length);
  const hasUiEvidence = issues.some((issue, index) => issue !== verified.review.issues[index]);
  if (!hasUiEvidence) return verified;
  return {
    review: { ...verified.review, issues },
    droppedCount: verified.droppedCount + droppedCount,
    unverifiedIssueIndexes,
  };
};
