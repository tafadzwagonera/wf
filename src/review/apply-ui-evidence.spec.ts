import * as fs from 'fs';
import * as path from 'path';
import { createTempDir } from '../common/testing/temp-dir';
import { CodeIssue, CodeReview } from '../common/types/review.schema';
import { applyUiEvidence } from './apply-ui-evidence';
import { VerifiedReviewEvidence } from './verify-review-evidence';

const createMockIssue = (overrides: Partial<CodeIssue> = {}): CodeIssue => ({
  severity: 'warning',
  message: 'm',
  ...overrides,
});

const createMockVerified = (issues: CodeIssue[], unverifiedIssueIndexes: number[]): VerifiedReviewEvidence => ({
  review: { summary: 's', issues, suggestions: [], approved: true } as CodeReview,
  droppedCount: 0,
  unverifiedIssueIndexes,
  evidenceDemotions: [],
});

const buildEvidenceDir = (): string => {
  const dir = createTempDir('ui-evidence');
  fs.mkdirSync(path.join(dir, 'title'));
  fs.writeFileSync(path.join(dir, 'title', 'screenshot-1.png'), 'png');
  fs.writeFileSync(path.join(dir, 'title', 'snapshot-1.txt'), 'txt');
  fs.writeFileSync(path.join(dir, 'title', 'result.json'), '{}');
  fs.writeFileSync(path.join(dir, 'title', 'console.json'), '[]');
  return dir;
};

describe('applyUiEvidence', () => {
  afterEach(() => jest.restoreAllMocks());

  it('keeps citations whose file exists and removes the issue from the unverified list', () => {
    const issue = createMockIssue({ uiEvidence: [{ scenario: 'title', file: 'screenshot-1.png' }] });
    const result = applyUiEvidence(createMockVerified([issue], [0]), { evidenceDir: buildEvidenceDir() });
    expect(result.review.issues[0].uiEvidence).toEqual([{ scenario: 'title', file: 'screenshot-1.png' }]);
    expect(result.unverifiedIssueIndexes).toEqual([]);
    expect(result.droppedCount).toBe(0);
  });

  it.each(['screenshot-1.png', 'snapshot-1.txt'])('keeps a citation to %s and clears the unverified flag', file => {
    const evidenceDir = buildEvidenceDir();
    const issue = createMockIssue({ uiEvidence: [{ scenario: 'title', file }] });
    const result = applyUiEvidence(createMockVerified([issue], [0]), { evidenceDir });
    expect(result.review.issues[0].uiEvidence).toEqual([{ scenario: 'title', file }]);
    expect(result.unverifiedIssueIndexes).toEqual([]);
    expect(result.droppedCount).toBe(0);
  });

  it.each(['result.json', 'console.json'])('drops an existing %s citation and keeps the issue unverified', file => {
    const evidenceDir = buildEvidenceDir();
    const issue = createMockIssue({ uiEvidence: [{ scenario: 'title', file }] });
    const result = applyUiEvidence(createMockVerified([issue], [0]), { evidenceDir });
    expect(result.review.issues[0].uiEvidence).toBeUndefined();
    expect(result.unverifiedIssueIndexes).toEqual([0]);
    expect(result.droppedCount).toBe(1);
  });

  it('drops a path-traversal citation shaped like an evidence file', () => {
    const evidenceDir = buildEvidenceDir();
    const issue = createMockIssue({ uiEvidence: [{ scenario: 'title', file: '../x/screenshot-1.png' }] });
    const result = applyUiEvidence(createMockVerified([issue], [0]), { evidenceDir });
    expect(result.review.issues[0].uiEvidence).toBeUndefined();
    expect(result.unverifiedIssueIndexes).toEqual([0]);
    expect(result.droppedCount).toBe(1);
  });

  it('drops citations whose file is missing and keeps the issue unverified', () => {
    const issue = createMockIssue({ uiEvidence: [{ scenario: 'title', file: 'nope.png' }] });
    const result = applyUiEvidence(createMockVerified([issue], [0]), { evidenceDir: buildEvidenceDir() });
    expect(result.review.issues[0].uiEvidence).toBeUndefined();
    expect(result.unverifiedIssueIndexes).toEqual([0]);
    expect(result.droppedCount).toBe(1);
  });

  it('drops citations that escape the evidence directory', () => {
    const issue = createMockIssue({ uiEvidence: [{ scenario: '..', file: 'package.json' }, { scenario: 'title', file: '../../package.json' }] });
    const result = applyUiEvidence(createMockVerified([issue], [0]), { evidenceDir: buildEvidenceDir() });
    expect(result.review.issues[0].uiEvidence).toBeUndefined();
    expect(result.droppedCount).toBe(2);
  });

  it('keeps only the valid citations of a mixed list and un-demotes only that issue', () => {
    const mixed = createMockIssue({
      uiEvidence: [{ scenario: 'title', file: 'screenshot-1.png' }, { scenario: 'title', file: 'gone.png' }],
    });
    const plain = createMockIssue();
    const result = applyUiEvidence(createMockVerified([mixed, plain], [0, 1]), { evidenceDir: buildEvidenceDir() });
    expect(result.review.issues[0].uiEvidence).toEqual([{ scenario: 'title', file: 'screenshot-1.png' }]);
    expect(result.unverifiedIssueIndexes).toEqual([1]);
    expect(result.droppedCount).toBe(1);
  });

  it('returns the input untouched when no issue carries uiEvidence', () => {
    const verified = createMockVerified([createMockIssue()], [0]);
    expect(applyUiEvidence(verified, { evidenceDir: buildEvidenceDir() })).toEqual(verified);
  });
});
