import { verifyReviewEvidence, verifyEntryPointTrace, verifyConcreteTrigger, checkGraduatedEvidence } from './verify-review-evidence';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTempDir } from '../common/testing/temp-dir';
import { buildMultiRepoFileReader } from '../common/utils/build-repo-file-reader';
import type { CodeReview } from '../common/types/review.schema';

const fileLines = [
  'const a = 1;',
  '// Equality, not the bucket compiler: min = max would distribute.',
  'export const compile = () => {',
  '  return a;',
  '};',
];

const noDeletedFiles = new Set<string>();

const readLines = (file: string): string[] | undefined => (file === 'src/a.ts' ? fileLines : undefined);

const buildReview = (evidence: unknown[]): CodeReview => ({
  summary: 's',
  issues: [{ severity: 'warning', message: 'm', evidence } as never],
  suggestions: [],
  approved: true,
});

describe('verifyReviewEvidence', () => {
  afterEach(() => jest.restoreAllMocks());

  it('keeps a citation whose quote is on the cited line', () => {
    const citation = { file: 'src/a.ts', line: 3, quote: 'export const compile', note: 'n' };

    const { review, droppedCount } = verifyReviewEvidence(buildReview([citation]), readLines, noDeletedFiles);

    expect(review.issues[0].evidence).toEqual([citation]);
    expect(droppedCount).toBe(0);
  });

  it('moves the line to the nearest line holding the quote', () => {
    const { review, droppedCount } = verifyReviewEvidence(
      buildReview([{ file: 'src/a.ts', line: 5, quote: '// Equality, not the bucket compiler' }]),
      readLines, noDeletedFiles,
    );

    expect(review.issues[0].evidence).toEqual([
      { file: 'src/a.ts', line: 2, quote: '// Equality, not the bucket compiler' },
    ]);
    expect(droppedCount).toBe(0);
  });

  it('matches the quote ignoring whitespace differences', () => {
    const { review } = verifyReviewEvidence(
      buildReview([{ file: 'src/a.ts', line: 4, quote: 'return   a;' }]), readLines, noDeletedFiles,
    );

    expect(review.issues[0].evidence?.[0].line).toBe(4);
  });

  it.each([
    ['a quote that is not near the cited line', { file: 'src/a.ts', line: 1, quote: 'nowhere to be found' }],
    ['a citation without a quote', { file: 'src/a.ts', line: 3 }],
    ['an empty quote', { file: 'src/a.ts', line: 3, quote: '   ' }],
    ['an unreadable file', { file: 'src/missing.ts', line: 1, quote: 'const a' }],
    ['a line past the end of the file', { file: 'src/a.ts', line: 99, quote: 'const a = 1;' }],
  ])('drops %s', (_label, citation) => {
    const { review, droppedCount } = verifyReviewEvidence(buildReview([citation]), readLines, noDeletedFiles);

    expect(review.issues[0].evidence).toBeUndefined();
    expect(droppedCount).toBe(1);
  });

  it('keeps verified citations and drops the rest of the same issue', () => {
    const good = { file: 'src/a.ts', line: 4, quote: 'return a;' };

    const { review, droppedCount } = verifyReviewEvidence(
      buildReview([good, { file: 'src/a.ts', line: 4, quote: 'bogus' }]), readLines, noDeletedFiles,
    );

    expect(review.issues[0].evidence).toEqual([good]);
    expect(droppedCount).toBe(1);
  });

  it('reads each file once per review', () => {
    const mockRead = jest.fn(readLines);

    verifyReviewEvidence(
      buildReview([{ file: 'src/a.ts', line: 1, quote: 'const a' }, { file: 'src/a.ts', line: 4, quote: 'return a' }]),
      mockRead, noDeletedFiles,
    );

    expect(mockRead).toHaveBeenCalledTimes(1);
    expect(mockRead).toHaveBeenCalledWith('src/a.ts');
  });

  it('leaves issues without evidence untouched', () => {
    const review: CodeReview = {
      summary: 's', issues: [{ severity: 'info', message: 'm' }], suggestions: [], approved: true,
    };

    const result = verifyReviewEvidence(review, readLines, noDeletedFiles);

    expect(result.review.issues).toEqual(review.issues);
    expect(result.droppedCount).toBe(0);
  });

  describe('unverified issues', () => {
    const buildIssuesReview = (...issues: Record<string, unknown>[]): CodeReview => ({
      summary: 's',
      issues: issues.map(issue => ({ message: 'm', ...issue }) as never),
      suggestions: [],
      approved: true,
    });

    it('lists a warning whose only citation points at a file that cannot be read', () => {
      const evidence = [{ file: 'src/missing.ts', line: 1, quote: 'const a' }];

      const { unverifiedIssueIndexes } = verifyReviewEvidence(
        buildIssuesReview({ severity: 'warning', evidence }), readLines, noDeletedFiles,
      );

      expect(unverifiedIssueIndexes).toEqual([0]);
    });

    it('does not list a warning whose only citation points at a file the diff deletes', () => {
      const evidence = [{ file: 'src/missing.ts', line: 1, quote: 'const a' }];

      const { unverifiedIssueIndexes } = verifyReviewEvidence(
        buildIssuesReview({ severity: 'warning', evidence }), readLines, new Set(['src/missing.ts']),
      );

      expect(unverifiedIssueIndexes).toEqual([]);
    });

    it('lists warnings and errors without evidence, without a quote, or with a quote that is absent', () => {
      const { unverifiedIssueIndexes } = verifyReviewEvidence(
        buildIssuesReview(
          { severity: 'warning' },
          { severity: 'warning', evidence: [{ file: 'src/a.ts', line: 3 }] },
          { severity: 'error', evidence: [{ file: 'src/a.ts', line: 3, quote: 'nowhere to be found' }] },
        ),
        readLines, noDeletedFiles,
      );

      expect(unverifiedIssueIndexes).toEqual([0, 1, 2]);
    });

    it('never lists info issues or documentation warnings', () => {
      const { unverifiedIssueIndexes } = verifyReviewEvidence(
        buildIssuesReview(
          { severity: 'info' },
          { severity: 'warning', origin: 'documentation' },
          { severity: 'warning', file: 'README.md' },
        ),
        readLines, noDeletedFiles,
      );

      expect(unverifiedIssueIndexes).toEqual([]);
    });

    it('does not list a warning with one verified and one failed citation', () => {
      const { unverifiedIssueIndexes } = verifyReviewEvidence(
        buildIssuesReview({
          severity: 'warning',
          evidence: [
            { file: 'src/a.ts', line: 4, quote: 'return a;' },
            { file: 'src/a.ts', line: 4, quote: 'bogus' },
          ],
        }),
        readLines, noDeletedFiles,
      );

      expect(unverifiedIssueIndexes).toEqual([]);
    });
  });

  describe('issue line', () => {
    const buildIssueReview = (issue: Record<string, unknown>): CodeReview => ({
      summary: 's',
      issues: [{ severity: 'warning', message: 'm', ...issue } as never],
      suggestions: [],
      approved: true,
    });

    it('moves the issue line to the line holding its quote', () => {
      const { review, droppedCount } = verifyReviewEvidence(
        buildIssueReview({ file: 'src/a.ts', line: 1, quote: '// Equality, not the bucket compiler' }),
        readLines, noDeletedFiles,
      );

      expect(review.issues[0].line).toBe(2);
      expect(droppedCount).toBe(0);
    });

    it('drops the line and end line when the quote is not near the issue line', () => {
      const { review, droppedCount } = verifyReviewEvidence(
        buildIssueReview({ file: 'src/a.ts', line: 3, endLine: 4, quote: 'nowhere to be found' }),
        readLines, noDeletedFiles,
      );

      expect(review.issues[0].line).toBeUndefined();
      expect(review.issues[0].endLine).toBeUndefined();
      expect(droppedCount).toBe(1);
    });

    it('shifts the end line by the same amount as the line', () => {
      const { review } = verifyReviewEvidence(
        buildIssueReview({ file: 'src/a.ts', line: 1, endLine: 2, quote: 'export const compile' }),
        readLines, noDeletedFiles,
      );

      expect(review.issues[0].line).toBe(3);
      expect(review.issues[0].endLine).toBe(4);
    });

    it.each([
      ['has no quote', { file: 'src/a.ts', line: 1 }],
      ['is in an unreadable file', { file: 'src/missing.ts', line: 1, quote: 'const a' }],
      ['has no line', { file: 'src/a.ts', quote: 'const a' }],
    ])('leaves an issue alone when it %s', (_label, issue) => {
      const { review, droppedCount } = verifyReviewEvidence(buildIssueReview(issue), readLines, noDeletedFiles);

      expect(review.issues[0]).toEqual(expect.objectContaining(issue));
      expect(droppedCount).toBe(0);
    });
  });
});

describe('verifyReviewEvidence across repositories', () => {
  let anchorDir: string;
  let contextDir: string;

  beforeEach(() => {
    const root = createTempDir('verify-evidence-repos-');
    anchorDir = path.join(root, 'repo-a');
    contextDir = path.join(root, 'repo-b');
    fs.mkdirSync(path.join(anchorDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(contextDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(anchorDir, 'src/shared.ts'), 'export const anchorOnly = 1;\n');
    fs.writeFileSync(path.join(contextDir, 'src/client.ts'), 'x\nexport const consumer = call();\n');
  });

  afterEach(() => jest.restoreAllMocks());

  const buildReader = () => buildMultiRepoFileReader({ anchorDir, contextDirs: [contextDir] });

  it('keeps a <repo-basename>/<path> citation and does not demote its warning', () => {
    const citation = { file: 'repo-b/src/client.ts', line: 1, quote: 'export const consumer' };

    const { review, unverifiedIssueIndexes } = verifyReviewEvidence(
      buildReview([citation]), buildReader(), noDeletedFiles,
    );

    expect(review.issues[0].evidence).toEqual([{ ...citation, line: 2 }]);
    expect(unverifiedIssueIndexes).toEqual([]);
  });

  it('keeps the line of an issue located in a context repository', () => {
    const review: CodeReview = {
      summary: 's', suggestions: [], approved: true,
      issues: [{
        severity: 'info', message: 'm', file: 'repo-b/src/client.ts', line: 2, quote: 'export const consumer',
      } as never],
    };

    const verified = verifyReviewEvidence(review, buildReader(), noDeletedFiles);

    expect(verified.review.issues[0]).toEqual(expect.objectContaining({ file: 'repo-b/src/client.ts', line: 2 }));
    expect(verified.droppedCount).toBe(0);
  });

  it('reads the anchor repository first when the same relative path exists there', () => {
    fs.mkdirSync(path.join(anchorDir, 'repo-b'), { recursive: true });
    fs.writeFileSync(path.join(anchorDir, 'repo-b/src.ts'), 'anchor copy\n');
    const citation = { file: 'repo-b/src.ts', line: 1, quote: 'anchor copy' };

    const { review } = verifyReviewEvidence(buildReview([citation]), buildReader(), noDeletedFiles);

    expect(review.issues[0].evidence).toEqual([citation]);
  });

  it('reads an <anchor-basename>/<path> citation from the anchor repository', () => {
    const citation = { file: 'repo-a/src/shared.ts', line: 1, quote: 'export const anchorOnly' };

    const { review } = verifyReviewEvidence(buildReview([citation]), buildReader(), noDeletedFiles);

    expect(review.issues[0].evidence).toEqual([citation]);
  });

  it('drops a citation that escapes the context repository root', () => {
    const citation = { file: 'repo-b/../repo-a/src/shared.ts', line: 1, quote: 'anchorOnly' };

    const { review } = verifyReviewEvidence(buildReview([citation]), buildReader(), noDeletedFiles);

    expect(review.issues[0].evidence).toBeUndefined();
  });
});

describe('verifyEntryPointTrace', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns verified true when every step quote matches', () => {
    const trace = {
      entryPoint: 'POST /api/users',
      steps: [
        { file: 'src/a.ts', line: 3, quote: 'export const compile' },
        { file: 'src/a.ts', line: 4, quote: 'return a;' },
      ],
    };

    const result = verifyEntryPointTrace(trace, readLines);

    expect(result.verified).toBe(true);
  });

  it('returns verified false when a step quote does not match', () => {
    const trace = {
      entryPoint: 'POST /api/users',
      steps: [
        { file: 'src/a.ts', line: 3, quote: 'export const compile' },
        { file: 'src/a.ts', line: 4, quote: 'nowhere to be found' },
      ],
    };

    const result = verifyEntryPointTrace(trace, readLines);

    expect(result.verified).toBe(false);
  });

  it('returns verified false when a step file cannot be read', () => {
    const trace = {
      entryPoint: 'POST /api/users',
      steps: [
        { file: 'src/missing.ts', line: 1, quote: 'const a' },
      ],
    };

    const result = verifyEntryPointTrace(trace, readLines);

    expect(result.verified).toBe(false);
  });

  it('returns verified false when a step has no quote', () => {
    const trace = {
      entryPoint: 'POST /api/users',
      steps: [
        { file: 'src/a.ts', line: 3 } as never,
      ],
    };

    const result = verifyEntryPointTrace(trace, readLines);

    expect(result.verified).toBe(false);
  });
});

describe('verifyConcreteTrigger', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns verified false when triggerPath is not provided', () => {
    const trigger = {
      input: 'x',
      expectedOutput: 'y',
      actualOutput: 'z',
    };

    const result = verifyConcreteTrigger(trigger, readLines);

    expect(result.verified).toBe(false);
  });

  it('returns verified true when triggerPath citations all match', () => {
    const trigger = {
      input: 'x',
      expectedOutput: 'y',
      actualOutput: 'z',
      triggerPath: [
        { file: 'src/a.ts', line: 3, quote: 'export const compile' },
      ],
    };

    const result = verifyConcreteTrigger(trigger, readLines);

    expect(result.verified).toBe(true);
  });

  it('returns verified false when a triggerPath quote does not match', () => {
    const trigger = {
      input: 'x',
      expectedOutput: 'y',
      actualOutput: 'z',
      triggerPath: [
        { file: 'src/a.ts', line: 3, quote: 'nowhere' },
      ],
    };

    const result = verifyConcreteTrigger(trigger, readLines);

    expect(result.verified).toBe(false);
  });
});

describe('checkGraduatedEvidence', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns empty object for info severity', () => {
    const issue = { severity: 'info' as const, message: 'm' };

    const result = checkGraduatedEvidence(issue, readLines);

    expect(result).toEqual({});
  });

  it('returns empty object for documentation issue', () => {
    const issue = { severity: 'warning' as const, message: 'm', origin: 'documentation' as const };

    const result = checkGraduatedEvidence(issue, readLines);

    expect(result).toEqual({});
  });

  it('returns demoteTo info for warning without verified entryPointTrace', () => {
    const issue = { severity: 'warning' as const, message: 'm' };

    const result = checkGraduatedEvidence(issue, readLines);

    expect(result).toEqual({ demoteTo: 'info' });
  });

  it('returns empty object for warning with verified entryPointTrace', () => {
    const issue = {
      severity: 'warning' as const,
      message: 'm',
      entryPointTrace: {
        entryPoint: 'POST /api/x',
        steps: [{ file: 'src/a.ts', line: 3, quote: 'export const compile' }],
      },
    };

    const result = checkGraduatedEvidence(issue, readLines);

    expect(result).toEqual({});
  });

  it('returns demoteTo warning for error with verified trace but no trigger', () => {
    const issue = {
      severity: 'error' as const,
      message: 'm',
      entryPointTrace: {
        entryPoint: 'POST /api/x',
        steps: [{ file: 'src/a.ts', line: 3, quote: 'export const compile' }],
      },
    };

    const result = checkGraduatedEvidence(issue, readLines);

    expect(result).toEqual({ demoteTo: 'warning' });
  });

  it('returns demoteTo info for error with neither trace nor trigger', () => {
    const issue = { severity: 'error' as const, message: 'm' };

    const result = checkGraduatedEvidence(issue, readLines);

    expect(result).toEqual({ demoteTo: 'info' });
  });

  it('returns empty object for error with verified trace and trigger', () => {
    const issue = {
      severity: 'error' as const,
      message: 'm',
      entryPointTrace: {
        entryPoint: 'POST /api/x',
        steps: [{ file: 'src/a.ts', line: 3, quote: 'export const compile' }],
      },
      concreteTrigger: {
        input: 'x',
        expectedOutput: 'y',
        actualOutput: 'z',
        triggerPath: [{ file: 'src/a.ts', line: 4, quote: 'return a;' }],
      },
    };

    const result = checkGraduatedEvidence(issue, readLines);

    expect(result).toEqual({});
  });

  it('returns demoteTo warning for error with verified trace but unverified trigger', () => {
    const issue = {
      severity: 'error' as const,
      message: 'm',
      entryPointTrace: {
        entryPoint: 'POST /api/x',
        steps: [{ file: 'src/a.ts', line: 3, quote: 'export const compile' }],
      },
      concreteTrigger: {
        input: 'x',
        expectedOutput: 'y',
        actualOutput: 'z',
      },
    };

    const result = checkGraduatedEvidence(issue, readLines);

    expect(result).toEqual({ demoteTo: 'warning' });
  });
});

describe('verifyReviewEvidence with graduated evidence', () => {
  afterEach(() => jest.restoreAllMocks());

  it('includes evidenceDemotions in result when warning lacks entryPointTrace', () => {
    const review: CodeReview = {
      summary: 's',
      issues: [{ severity: 'warning', message: 'm' }],
      suggestions: [],
      approved: true,
    };

    const result = verifyReviewEvidence(review, readLines, noDeletedFiles);

    expect(result.evidenceDemotions).toEqual([{ index: 0, demoteTo: 'info' }]);
  });

  it('includes evidenceDemotions when error lacks both trace and trigger', () => {
    const review: CodeReview = {
      summary: 's',
      issues: [{ severity: 'error', message: 'm' }],
      suggestions: [],
      approved: true,
    };

    const result = verifyReviewEvidence(review, readLines, noDeletedFiles);

    expect(result.evidenceDemotions).toEqual([{ index: 0, demoteTo: 'info' }]);
  });

  it('includes no evidenceDemotions for fully evidenced error', () => {
    const review: CodeReview = {
      summary: 's',
      issues: [{
        severity: 'error',
        message: 'm',
        entryPointTrace: {
          entryPoint: 'x',
          steps: [{ file: 'src/a.ts', line: 3, quote: 'export const compile' }],
        },
        concreteTrigger: {
          input: 'x',
          expectedOutput: 'y',
          actualOutput: 'z',
          triggerPath: [{ file: 'src/a.ts', line: 4, quote: 'return a;' }],
        },
      }],
      suggestions: [],
      approved: true,
    };

    const result = verifyReviewEvidence(review, readLines, noDeletedFiles);

    expect(result.evidenceDemotions).toEqual([]);
  });

  it.each(['warning', 'error'] as const)('does not demote a %s that cites a file the diff deletes', severity => {
    const review: CodeReview = {
      summary: 's',
      issues: [{ severity, message: 'm', evidence: [{ file: 'src/removed.ts', line: 1, quote: 'const a' }] }],
      suggestions: [],
      approved: true,
    };

    const result = verifyReviewEvidence(review, readLines, new Set(['src/removed.ts']));

    expect(result.evidenceDemotions).toEqual([]);
  });

  it('still demotes a warning that cites a surviving file without an entry-point trace', () => {
    const review: CodeReview = {
      summary: 's',
      issues: [{ severity: 'warning', message: 'm', evidence: [{ file: 'src/a.ts', line: 1, quote: 'const a' }] }],
      suggestions: [],
      approved: true,
    };

    const result = verifyReviewEvidence(review, readLines, new Set(['src/removed.ts']));

    expect(result.evidenceDemotions).toEqual([{ index: 0, demoteTo: 'info' }]);
  });

  it('returns empty evidenceDemotions array by default', () => {
    const review: CodeReview = {
      summary: 's',
      issues: [{ severity: 'info', message: 'm' }],
      suggestions: [],
      approved: true,
    };

    const result = verifyReviewEvidence(review, readLines, noDeletedFiles);

    expect(result.evidenceDemotions).toEqual([]);
  });
});
