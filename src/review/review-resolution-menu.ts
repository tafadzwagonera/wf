import type { CodeIssue } from '../common/types/review.schema';
import type { ReviewSeverityFilter } from './build-review-resolution-ticket';
import { resolveDisplayedSeverity } from '../common/utils/risk-adjusted-severity';

export type ReviewResolutionChoice = 'resolve-all' | 'resolve-errors-warnings' | 'discuss' | 'exit';

export const hasErrorOrWarningIssues = (issues: CodeIssue[]): boolean =>
  issues.some(issue => resolveDisplayedSeverity(issue) !== 'info');

export const buildReviewResolutionChoices = (
  issues: CodeIssue[]
): { name: string; value: ReviewResolutionChoice }[] => {
  const errorsWarningsChoices: { name: string; value: ReviewResolutionChoice }[] = hasErrorOrWarningIssues(issues)
    ? [{ name: 'Resolve only errors and warnings', value: 'resolve-errors-warnings' }]
    : [];
  return [
    { name: 'Resolve all the issues', value: 'resolve-all' },
    ...errorsWarningsChoices,
    { name: 'Discuss the review', value: 'discuss' },
    { name: 'Exit stage', value: 'exit' },
  ];
};

export const toSeverityFilter = (choice: 'resolve-all' | 'resolve-errors-warnings'): ReviewSeverityFilter =>
  choice === 'resolve-all' ? 'all' : 'errors-warnings';
