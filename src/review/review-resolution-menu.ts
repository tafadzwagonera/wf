import type { CodeIssue } from '../common/types/review.schema';
import type { ReviewSeverityFilter } from './build-review-resolution-ticket';
import { resolveDisplayedSeverity } from '../common/utils/risk-adjusted-severity';

export type ReviewResolutionChoice = 'resolve-all' | 'resolve-high-medium' | 'discuss' | 'exit';

export const hasHighOrMediumIssues = (issues: CodeIssue[]): boolean =>
  issues.some(issue => resolveDisplayedSeverity(issue) !== 'low');

export const buildReviewResolutionChoices = (
  issues: CodeIssue[]
): { name: string; value: ReviewResolutionChoice }[] => {
  const highMediumChoices: { name: string; value: ReviewResolutionChoice }[] = hasHighOrMediumIssues(issues)
    ? [{ name: 'Resolve only high and medium issues', value: 'resolve-high-medium' }]
    : [];
  return [
    { name: 'Resolve all the issues', value: 'resolve-all' },
    ...highMediumChoices,
    { name: 'Discuss the review', value: 'discuss' },
    { name: 'Exit stage', value: 'exit' },
  ];
};

export const toSeverityFilter = (choice: 'resolve-all' | 'resolve-high-medium'): ReviewSeverityFilter =>
  choice === 'resolve-all' ? 'all' : 'high-medium';
