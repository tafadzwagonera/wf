import type { CodeIssue } from '../common/types/review.schema';
import {
  buildReviewResolutionChoices,
  hasErrorOrWarningIssues,
  toSeverityFilter,
} from './review-resolution-menu';

const createMockIssue = (overrides: Partial<CodeIssue> = {}): CodeIssue => ({
  severity: 'info', message: 'm', ...overrides,
});

describe('review resolution menu', () => {
  describe('hasErrorOrWarningIssues', () => {
    it.each([
      ['an error with full risk', [createMockIssue({ severity: 'error', risk: 1 })], true],
      ['a warning with full risk', [createMockIssue({ severity: 'warning', risk: 1 })], true],
      ['only info issues', [createMockIssue()], false],
      ['an error demoted to info by a tiny risk', [createMockIssue({ severity: 'error', risk: 0.05 })], false],
    ])('is decided by displayed severity for %s', (_label, issues, expected) => {
      expect(hasErrorOrWarningIssues(issues)).toBe(expected);
    });
  });

  describe('buildReviewResolutionChoices', () => {
    it('offers resolve all, discuss and exit when only info issues exist', () => {
      expect(buildReviewResolutionChoices([createMockIssue()])).toEqual([
        { name: 'Resolve all the issues', value: 'resolve-all' },
        { name: 'Discuss the review', value: 'discuss' },
        { name: 'Exit stage', value: 'exit' },
      ]);
    });

    it('adds the errors and warnings option when one is displayed', () => {
      const choices = buildReviewResolutionChoices([createMockIssue({ severity: 'error', risk: 1 })]);

      expect(choices.map(choice => choice.name)).toEqual([
        'Resolve all the issues',
        'Resolve only errors and warnings',
        'Discuss the review',
        'Exit stage',
      ]);
    });
  });

  describe('toSeverityFilter', () => {
    it.each([
      ['resolve-all', 'all'],
      ['resolve-errors-warnings', 'errors-warnings'],
    ] as const)('maps %s to %s', (choice, filter) => {
      expect(toSeverityFilter(choice)).toBe(filter);
    });
  });
});
