import {
  REVIEW_VERDICT_APPROVED, REVIEW_VERDICT_CHANGES_REQUESTED, type CodeReview,
} from '../common/types/review.schema';
import { isBlockingIssue } from './risk-adjusted-severity';

type VerdictReview = Partial<Pick<CodeReview, 'issues' | 'approvalReason' | 'modelApproved'>> & Pick<CodeReview, 'approved'>;

export const deriveApproval = (issues: CodeReview['issues'], modelApproved: boolean): boolean =>
  modelApproved && !issues.some(isBlockingIssue);

const formatVetoClause = (approvalReason: string | undefined): string =>
  approvalReason ? `model veto — ${approvalReason}` : 'model veto';

export const formatApprovalVerdict = (review: VerdictReview): string => {
  if (review.approved) return REVIEW_VERDICT_APPROVED;
  const blockingCount = (review.issues ?? []).filter(isBlockingIssue).length;
  const clauses = [
    review.modelApproved === false ? formatVetoClause(review.approvalReason) : undefined,
    blockingCount > 0 ? `${blockingCount} blocking issue(s)` : undefined,
  ].filter(clause => clause !== undefined);
  return clauses.length === 0
    ? REVIEW_VERDICT_CHANGES_REQUESTED
    : `${REVIEW_VERDICT_CHANGES_REQUESTED}: ${clauses.join('; ')}`;
};
