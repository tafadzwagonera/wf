import type { CodeReview } from '../common/types/review.schema';
import { isBlockingIssue } from '../common/utils/risk-adjusted-severity';

export const deriveApproval = (issues: CodeReview['issues'], modelApproved: boolean): boolean =>
  modelApproved && !issues.some(isBlockingIssue);
