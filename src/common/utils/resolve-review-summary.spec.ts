import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';
import { restoreEnv, withEnv } from '../testing/env';
import {
  findDatePrefixedReviewArtifact,
  findExistingReviewArtifact,
  listReviewArtifactVariants,
  resolveCustomReviewArtifactPath,
  resolveReviewArtifactPath,
  readReviewArtifactSummary,
} from './resolve-review-summary';

describe('resolveCustomReviewArtifactPath', () => {
  it('returns a review path in the custom artifact dir, not the tracker dir', () => {
    const result = resolveCustomReviewArtifactPath('/tmp/current-app', 'my-plan');
    expect(result).toMatch(/current-app\/my-plan-review\.md$/);
    expect(result).not.toMatch(/jira|bitbucket/);
  });
});

describe('resolveReviewArtifactPath', () => {
  it('returns path ending with jira/TICKET_KEY-review.md', () => {
    const result = resolveReviewArtifactPath('/tmp/current-app', 'jira', 'PROJ-123');
    expect(result).toMatch(/jira\/PROJ-123-review\.md$/);
  });

  it('handles different tracker names', () => {
    const jiraPath = resolveReviewArtifactPath('/tmp/test-app', 'jira', 'TICKET-1');
    const bitbucketPath = resolveReviewArtifactPath('/tmp/test-app', 'bitbucket', 'TICKET-1');
    expect(jiraPath).toMatch(/jira\/TICKET-1-review\.md$/);
    expect(bitbucketPath).toMatch(/bitbucket\/TICKET-1-review\.md$/);

    expect(resolveReviewArtifactPath('/tmp/test-app', 'github', 'TICKET-1')).toMatch(/github\/TICKET-1-review\.md$/);
  });
});

describe('resolveReviewArtifactPath repo scope', () => {
  it('returns the scoped path in the given repo directory for a multi-repo wf issue review', () => {
    const result = resolveReviewArtifactPath('/tmp/repo-a', 'jira', 'PROJ-1', 'md', 'repo-b');
    expect(result).toMatch(/repo-a\/jira\/PROJ-1-repo-b-review\.md$/);
  });

  it('keeps the unscoped path when no scope is given', () => {
    expect(resolveReviewArtifactPath('/tmp/repo-a', 'jira', 'PROJ-1')).toMatch(/jira\/PROJ-1-review\.md$/);
  });
});

describe('resolveReviewArtifactPath format variants', () => {
  it.each(['json', 'yaml', 'yml'] as const)('returns a -review.%s path for that format', format => {
    const result = resolveReviewArtifactPath('/tmp/current-app', 'jira', 'PROJ-123', format);
    expect(result).toMatch(new RegExp(`jira/PROJ-123-review\\.${format}$`));
  });

  it('returns a custom-dir -review path in the requested format', () => {
    const result = resolveCustomReviewArtifactPath('/tmp/current-app', 'my-plan', 'json');
    expect(result).toMatch(/current-app\/my-plan-review\.json$/);
  });
});

describe('listReviewArtifactVariants', () => {
  it('lists one candidate per supported format sharing the stem', () => {
    const variants = listReviewArtifactVariants('/tmp/.wf/app/jira/PROJ-1-review.md');
    expect(variants).toEqual([
      '/tmp/.wf/app/jira/PROJ-1-review.json',
      '/tmp/.wf/app/jira/PROJ-1-review.md',
      '/tmp/.wf/app/jira/PROJ-1-review.yaml',
      '/tmp/.wf/app/jira/PROJ-1-review.yml',
    ]);
  });
});

describe('findExistingReviewArtifact', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join('/tmp', 'find-review-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('finds the artifact when it was written in a different format', () => {
    const yamlPath = path.join(tmpDir, 'PROJ-1-review.yaml');
    fs.writeFileSync(yamlPath, 'summary: x', 'utf-8');

    expect(findExistingReviewArtifact(path.join(tmpDir, 'PROJ-1-review.md'))).toBe(yamlPath);
  });

  it('returns null when no variant exists', () => {
    expect(findExistingReviewArtifact(path.join(tmpDir, 'PROJ-1-review.md'))).toBeNull();
  });
});

describe('readReviewArtifactSummary', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join('/tmp', 'resolve-review-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns null when file does not exist', () => {
    const nonexistent = path.join(tmpDir, 'nonexistent.md');
    const result = readReviewArtifactSummary(nonexistent);
    expect(result).toBeNull();
  });

  it('extracts summary from full-workflow markdown format', () => {
    const content = `# Code Review: PROJ-123

## Summary
This change refactors the auth module for clarity.

## Issues
- Issue 1
- Issue 2`;
    const filePath = path.join(tmpDir, 'review.md');
    fs.writeFileSync(filePath, content, 'utf-8');

    const result = readReviewArtifactSummary(filePath);
    expect(result).toBe('This change refactors the auth module for clarity.');
  });

  it('extracts summary from standalone cache text format with ISSUES FOUND', () => {
    const content = `SUMMARY:
This change adds JWT validation.

ISSUES FOUND (2):
1. [error] Missing null check
2. [warning] Performance issue`;
    const filePath = path.join(tmpDir, 'review.txt');
    fs.writeFileSync(filePath, content, 'utf-8');

    const result = readReviewArtifactSummary(filePath);
    expect(result).toBe('This change adds JWT validation.');
  });

  it('extracts summary from standalone cache text format with ISSUES: None', () => {
    const content = `SUMMARY:
Bug fix for token refresh race condition.

ISSUES: None
APPROVAL STATUS: Approved`;
    const filePath = path.join(tmpDir, 'review-none.txt');
    fs.writeFileSync(filePath, content, 'utf-8');

    const result = readReviewArtifactSummary(filePath);
    expect(result).toBe('Bug fix for token refresh race condition.');
  });

  it('returns null when neither format matches', () => {
    const content = 'This is just a plain text file with no structured summary.';
    const filePath = path.join(tmpDir, 'plain.txt');
    fs.writeFileSync(filePath, content, 'utf-8');

    const result = readReviewArtifactSummary(filePath);
    expect(result).toBeNull();
  });

  it('returns null when summary is empty', () => {
    const content = `# Code Review: PROJ-1

## Summary


## Issues
None`;
    const filePath = path.join(tmpDir, 'empty-summary.md');
    fs.writeFileSync(filePath, content, 'utf-8');

    const result = readReviewArtifactSummary(filePath);
    expect(result).toBeNull();
  });

  it('extracts the first target summary from a JSON cache artifact', () => {
    const reviewed = [{ title: 'T', diff: 'd', review: { summary: 'JSON summary text.', approved: true } }];
    const filePath = path.join(tmpDir, 'review.json');
    fs.writeFileSync(filePath, JSON.stringify(reviewed, null, 2), 'utf-8');

    expect(readReviewArtifactSummary(filePath)).toBe('JSON summary text.');
  });

  it.each(['yaml', 'yml'] as const)('extracts the first target summary from a %s cache artifact', extension => {
    const reviewed = [{ title: 'T', diff: 'd', review: { summary: 'YAML summary text.', approved: true } }];
    const filePath = path.join(tmpDir, `review.${extension}`);
    fs.writeFileSync(filePath, YAML.stringify(reviewed), 'utf-8');

    expect(readReviewArtifactSummary(filePath)).toBe('YAML summary text.');
  });

  it('returns null for a JSON artifact without a review summary', () => {
    const filePath = path.join(tmpDir, 'review.json');
    fs.writeFileSync(filePath, JSON.stringify([{ title: 'T', diff: 'd' }]), 'utf-8');

    expect(readReviewArtifactSummary(filePath)).toBeNull();
  });

  it('returns null for a malformed JSON artifact', () => {
    const filePath = path.join(tmpDir, 'review.json');
    fs.writeFileSync(filePath, '{not json', 'utf-8');

    expect(readReviewArtifactSummary(filePath)).toBeNull();
  });

  it('trims leading and trailing whitespace from summary', () => {
    const content = `# Code Review: PROJ-1

## Summary
  \n  Trimmed summary with whitespace  \n

## Issues
None`;
    const filePath = path.join(tmpDir, 'trim-test.md');
    fs.writeFileSync(filePath, content, 'utf-8');

    const result = readReviewArtifactSummary(filePath);
    expect(result).toBe('Trimmed summary with whitespace');
  });
});

describe('findDatePrefixedReviewArtifact', () => {
  let tmpDir: string;
  let appDir: string;
  let trackerDir: string;

  const touch = (dir: string, name: string, mtimeInSecs = 1000): string => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, 'x', 'utf-8');
    fs.utimesSync(filePath, mtimeInSecs, mtimeInSecs);
    return filePath;
  };

  const find = (token: string) => findDatePrefixedReviewArtifact('/tmp/current-app', 'jira', token);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join('/tmp', 'find-dated-review-'));
    withEnv({ WF_HOME: tmpDir });
    appDir = path.join(tmpDir, 'current-app');
    trackerDir = path.join(appDir, 'jira');
    fs.mkdirSync(trackerDir, { recursive: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('matches a dated stem in the custom dir for a bare token', () => {
    const expected = touch(appDir, '2026-10-20-reviewer-country-filter-review.md');

    expect(find('reviewer-country-filter')).toEqual({ artifactPath: expected, alternates: [] });
  });

  it('matches a dated stem in the tracker dir for a bare token', () => {
    const expected = touch(trackerDir, '2026-10-20-PROJ-1-review.yaml');

    expect(find('PROJ-1')).toEqual({ artifactPath: expected, alternates: [] });
  });

  it('does not match an undated stem', () => {
    touch(appDir, 'plan-review.json');

    expect(find('plan')).toBeNull();
  });

  it('does not match a partial token', () => {
    touch(appDir, '2026-10-20-reviewer-country-filter-review.md');

    expect(find('country')).toBeNull();
  });

  it('does not match a longer stem ending in -extra', () => {
    touch(appDir, '2026-10-20-plan-extra-review.md');

    expect(find('plan')).toBeNull();
  });

  it('does not match an artifact scoped to a different repository', () => {
    touch(appDir, '2026-10-20-plan-myrepo-review.md');

    expect(find('plan')).toBeNull();
  });

  it('matches only the running repository scoped artifact', () => {
    const expected = touch(appDir, '2026-10-20-plan-current-app-review.md');
    touch(appDir, '2026-10-20-plan-other-review.md');

    expect(find('plan')).toEqual({ artifactPath: expected, alternates: [] });
  });

  it('returns null when only another repository scoped artifact exists', () => {
    touch(appDir, '2026-10-20-plan-other-review.md');

    expect(find('plan')).toBeNull();
  });

  it('ranks scoped and unscoped artifacts by newest mtime', () => {
    const scoped = touch(appDir, '2026-10-20-plan-current-app-review.md', 1000);
    const unscoped = touch(appDir, '2026-10-20-plan-review.md', 3000);

    expect(find('plan')).toEqual({ artifactPath: unscoped, alternates: [scoped] });
  });

  it('treats regex metacharacters in the repository scope literally', () => {
    const dotDir = path.join(tmpDir, 'a.b');
    fs.mkdirSync(dotDir, { recursive: true });
    const expected = touch(dotDir, '2026-10-20-plan-a.b-review.md');
    touch(dotDir, '2026-10-20-plan-aXb-review.md');

    expect(findDatePrefixedReviewArtifact('/tmp/a.b', 'jira', 'plan')).toEqual({
      artifactPath: expected,
      alternates: []
    });
  });

  it('matches case-insensitively', () => {
    const expected = touch(appDir, '2026-10-20-PROJ-1-review.md');

    expect(find('proj-1')?.artifactPath).toBe(expected);
  });

  it('treats regex metacharacters in the token literally', () => {
    touch(appDir, '2026-10-20-planXmd-review.md');
    const expected = touch(appDir, '2026-10-20-plan.md-review.md');

    expect(find('plan.md')).toEqual({ artifactPath: expected, alternates: [] });
  });

  it('returns the newest match first with alternates newest-first', () => {
    const oldest = touch(appDir, '2026-10-18-plan-review.md', 1000);
    const newest = touch(trackerDir, '2026-10-20-plan-review.md', 3000);
    const middle = touch(appDir, '2026-10-19-plan-review.md', 2000);

    expect(find('plan')).toEqual({ artifactPath: newest, alternates: [middle, oldest] });
  });

  it('orders an mtime tie by path ascending', () => {
    const first = touch(appDir, '2026-10-19-plan-review.md', 2000);
    const second = touch(appDir, '2026-10-20-plan-review.md', 2000);

    expect(find('plan')).toEqual({ artifactPath: first, alternates: [second] });
  });

  it('returns null when neither directory exists', () => {
    fs.rmSync(appDir, { recursive: true, force: true });

    expect(find('plan')).toBeNull();
  });

  it('ignores matching directories', () => {
    fs.mkdirSync(path.join(appDir, '2026-10-20-plan-review.md'));

    expect(find('plan')).toBeNull();
  });
});

describe('finding a repo-scoped review artifact written by a multi-repo wf issue run', () => {
  let artifactDir: string;

  beforeEach(() => {
    artifactDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'scoped-review-'));
  });

  afterEach(() => {
    fs.rmSync(artifactDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('finds PROJ-1-repo-b-review.md and not the other repository\'s review', () => {
    const repoBReview = path.join(artifactDir, 'PROJ-1-repo-b-review.md');
    fs.writeFileSync(repoBReview, '# review');

    expect(findExistingReviewArtifact(path.join(artifactDir, 'PROJ-1-repo-b-review.md'))).toBe(repoBReview);
    expect(findExistingReviewArtifact(path.join(artifactDir, 'PROJ-1-repo-a-review.md'))).toBeNull();
  });

  it('finds a scoped review written in another format', () => {
    const jsonReview = path.join(artifactDir, 'PROJ-1-repo-b-review.json');
    fs.writeFileSync(jsonReview, '{}');

    expect(findExistingReviewArtifact(path.join(artifactDir, 'PROJ-1-repo-b-review.md'))).toBe(jsonReview);
  });
});
