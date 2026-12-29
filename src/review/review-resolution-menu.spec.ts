import type { CodeIssue } from '../common/types/review.schema';
import {
  buildReviewResolutionChoices,
  hasHighOrMediumIssues,
  toSeverityFilter,
} from './review-resolution-menu';

const createMockIssue = (overrides: Partial<CodeIssue> = {}): CodeIssue => ({
  severity: 'low', message: 'm', ...overrides,
});

describe('review resolution menu', () => {
  describe('hasHighOrMediumIssues', () => {
    it.each([
      ['an error with full risk', [createMockIssue({ severity: 'high', risk: 1 })], true],
      ['a warning with full risk', [createMockIssue({ severity: 'medium', risk: 1 })], true],
      ['only info issues', [createMockIssue()], false],
      ['an error demoted to info by a tiny risk', [createMockIssue({ severity: 'high', risk: 0.05 })], false],
    ])('is decided by displayed severity for %s', (_label, issues, expected) => {
      expect(hasHighOrMediumIssues(issues)).toBe(expected);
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
      const choices = buildReviewResolutionChoices([createMockIssue({ severity: 'high', risk: 1 })]);

      expect(choices.map(choice => choice.name)).toEqual([
        'Resolve all the issues',
        'Resolve only high and medium issues',
        'Discuss the review',
        'Exit stage',
      ]);
    });
  });

  describe('toSeverityFilter', () => {
    it.each([
      ['resolve-all', 'all'],
      ['resolve-high-medium', 'high-medium'],
    ] as const)('maps %s to %s', (choice, filter) => {
      expect(toSeverityFilter(choice)).toBe(filter);
    });
  });
});
