import type { CodeReview } from '../common/types/review.schema';
import { deriveRiskAdjustedSeverity, isDocumentationIssue } from './risk-adjusted-severity';

export const deriveApproval = (issues: CodeReview['issues'], modelApproved: boolean): boolean =>
  modelApproved && !issues.some(issue => !isDocumentationIssue(issue) && deriveRiskAdjustedSeverity(issue) === 'error');
