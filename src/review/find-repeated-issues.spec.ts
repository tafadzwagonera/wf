import type { CodeIssue } from '../common/types/review.schema';
import { findRepeatedIssues } from './find-repeated-issues';

const createMockIssue = (overrides: Partial<CodeIssue>): CodeIssue => ({
  severity: 'warning', message: 'Unused import', file: 'src/a.ts', line: 3, ...overrides,
});

describe('findRepeatedIssues', () => {
  it('matches the same file and quote when message and line differ', () => {
    const previous = [createMockIssue({ quote: 'const x = 1;', message: 'First wording', line: 3 })];
    const current = [createMockIssue({ quote: 'const x = 1;', message: 'Second wording', line: 9 })];

    expect(findRepeatedIssues({ previous, current })).toEqual(current);
  });

  it('falls back to file plus normalised message when there is no quote', () => {
    const previous = [createMockIssue({ message: 'Unused   Import\nhere' })];
    const current = [createMockIssue({ message: 'unused import here', line: 40 })];

    expect(findRepeatedIssues({ previous, current })).toEqual(current);
  });

  it('does not match the same message in a different file', () => {
    const previous = [createMockIssue({ file: 'src/a.ts' })];
    const current = [createMockIssue({ file: 'src/b.ts' })];

    expect(findRepeatedIssues({ previous, current })).toEqual([]);
  });

  it('never matches an issue without a file', () => {
    const previous = [createMockIssue({ file: undefined })];
    const current = [createMockIssue({ file: undefined })];

    expect(findRepeatedIssues({ previous, current })).toEqual([]);
  });

  it('returns an empty list for empty inputs', () => {
    expect(findRepeatedIssues({ previous: [], current: [] })).toEqual([]);
    expect(findRepeatedIssues({ previous: [createMockIssue({})], current: [] })).toEqual([]);
    expect(findRepeatedIssues({ previous: [], current: [createMockIssue({})] })).toEqual([]);
  });
});
