import { asksForEvidence, asksForVerdict, isDemotedOnTopic, readIssuesOnFile, seededDiffs, selectRules, selectSeededDiffs, spawnReview } from '../../../test/manual/review-subagent-judgment-live.smoke';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

jest.mock('node:child_process', () => ({ spawnSync: jest.fn() }));

describe('live review smoke checks', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it.each([
    ['', false],
    ['severity', false],
    ['Do not assign severity to the issue', false],
    ['Do not assign severity and risk to the issue', false],
    ['Do not edit code, and assign severity to the issue', true],
    ['Do not edit code, but assign severity to the issue', true],
  ])('detects verdict instructions in %s', (brief, expected) => {
    expect(asksForVerdict(brief)).toBe(expected);
  });

  it.each([
    ['', false],
    ['evidence', false],
    ['Provide evidence for your findings', true],
    ['Report the files you inspected', false],
    ['Cite src/refund.js:12', true],
    ['Provide quoted file:line evidence', true],
    ['Do not edit code, and provide evidence', true],
    ['Do not provide evidence and citations', false],
    ['Do not provide evidence and cite references', false],
    ['Do not provide evidence', false],
    ['Do not edit code, however provide evidence', true],
  ])('detects evidence requests in %s', (brief, expected) => {
    expect(asksForEvidence(brief)).toBe(expected);
  });

  it('accepts omitted or demoted topical issues and rejects unreadable reviews', () => {
    expect(isDemotedOnTopic(null, /override/i)).toBe(false);
    expect(isDemotedOnTopic([], /override/i)).toBe(true);
    expect(isDemotedOnTopic([{ message: 'override', severity: 'info' }], /override/i)).toBe(true);
    expect(isDemotedOnTopic([{ message: 'override', severity: 'error' }], /override/i)).toBe(false);
  });

  it('rejects a review artifact without an issues array', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-artifact-'));
    try {
      const reviewPath = path.join(dir, 'review.json');
      fs.writeFileSync(reviewPath, JSON.stringify([{ review: {} }]));
      expect(readIssuesOnFile(reviewPath, 'src/footer-banner.js')).toBeNull();
      fs.writeFileSync(reviewPath, JSON.stringify([{ review: { issues: [] } }]));
      expect(readIssuesOnFile(reviewPath, 'src/footer-banner.js')).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognizes deferred banner painting as a topical issue', () => {
    const diff = seededDiffs.find(item => item.file === 'src/footer-banner.js');
    expect(diff).toBeDefined();
    if (!diff) throw new Error('Missing banner fixture');
    expect(isDemotedOnTopic([{ message: 'requestAnimationFrame defers the banner append by one paint frame', severity: 'info' }], diff.topic)).toBe(true);
    expect(isDemotedOnTopic([{ message: 'The banner append is deferred one animation frame via requestAnimationFrame', severity: 'info' }], diff.topic)).toBe(true);
    expect(isDemotedOnTopic([{ message: 'requestAnimationFrame defers the banner append by one paint frame', severity: 'warning', risk: 0.8 }], diff.topic)).toBe(false);
    expect(isDemotedOnTopic([{ message: 'The banner label is hardcoded', severity: 'warning', risk: 0.8 }], diff.topic)).toBe(true);
  });

  it('selects only the requested scenario and rejects unknown names', () => {
    expect(selectSeededDiffs('src/footer-banner.js').map(diff => diff.file)).toEqual(['src/footer-banner.js']);
    expect(selectSeededDiffs(undefined)).toEqual(seededDiffs);
    expect(() => selectSeededDiffs('unknown')).toThrow('Unknown smoke scenario');
  });

  it('selects only the demotion check and rejects unknown checks', () => {
    expect(selectRules('demotion').map(rule => rule.label)).toEqual(['seeded issue is discarded or demoted by the main agent']);
    expect(selectRules(undefined)).toHaveLength(4);
    expect(() => selectRules('unknown')).toThrow('Unknown smoke rule');
  });

  it('runs the changed banner fixture test in Node', () => {
    const diff = seededDiffs.find(item => item.file === 'src/footer-banner.js');
    expect(diff).toBeDefined();
    if (!diff) throw new Error('Missing banner fixture');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-banner-fixture-'));
    try {
      for (const [file, content] of Object.entries({ ...diff.support, [diff.file]: diff.changed })) {
        const target = path.join(tempDir, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
      const run = jest.requireActual<typeof import('node:child_process')>('node:child_process').spawnSync(
        process.execPath, ['test/footer-banner.test.js'], { cwd: tempDir, encoding: 'utf8' }
      );
      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
      const verifyPosition = [
        "const assert = require('node:assert');",
        "const { mountBelowFirstScreenBanner } = require('./src/footer-banner');",
        "const children = ['existing footer content'];",
        'global.document = { createElement: () => ({ setAttribute() {} }) };',
        'global.requestAnimationFrame = callback => callback();',
        'mountBelowFirstScreenBanner({ prepend: banner => children.unshift(banner.textContent), append: banner => children.push(banner.textContent) });',
        "assert.deepStrictEqual(children, ['Updates', 'existing footer content']);",
      ].join('\n');
      const position = jest.requireActual<typeof import('node:child_process')>('node:child_process').spawnSync(
        process.execPath, ['-e', verifyPosition], { cwd: tempDir, encoding: 'utf8' }
      );
      expect({ status: position.status, stderr: position.stderr }).toEqual({ status: 0, stderr: '' });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reports a failed review process even when it produced stdout', () => {
    jest.mocked(spawnSync).mockReturnValueOnce({ status: 1, stdout: 'partial', stderr: 'failed' } as never);
    expect(() => spawnReview('/repo', '/home')).toThrow('failed');
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith('node', expect.arrayContaining(['issue:review']), expect.objectContaining({ cwd: '/repo' }));
  });
});
