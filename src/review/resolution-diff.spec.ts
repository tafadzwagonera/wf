import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../common/testing/env';
import { createTempDir } from '../common/testing/temp-dir';
import { createResolutionDiffDir, saveResolutionDiff } from './resolution-diff';

const createMockLogger = (warnSpy = jest.fn()) => ({ warn: warnSpy });

describe('resolution diff storage', () => {
  let tmpDir: string;

  let createdDirs: string[];

  beforeEach(() => {
    tmpDir = fs.realpathSync(createTempDir('resolution-diff'));
    createdDirs = [];
    withEnv({ TMPDIR: tmpDir });
  });

  afterEach(() => {
    restoreEnv();
    for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('creates a different existing directory on every call', () => {
    const first = createResolutionDiffDir();
    const second = createResolutionDiffDir();
    createdDirs.push(first, second);

    expect(first).not.toBe(second);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(true);
    expect(fs.realpathSync(first).startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
    expect(fs.realpathSync(second).startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
  });

  it('writes the diff to round-<n>.diff and returns the path', () => {
    const dir = createResolutionDiffDir();
    createdDirs.push(dir);

    const saved = saveResolutionDiff({ dir, round: 2, diff: 'diff --git a b', logger: createMockLogger() });

    expect(saved?.endsWith('round-2.diff')).toBe(true);
    expect(fs.readFileSync(saved as string, 'utf8')).toBe('diff --git a b');
  });

  it('warns and returns undefined when the write fails', () => {
    const warnSpy = jest.fn();
    const dir = path.join(tmpDir, 'missing');

    const saved = saveResolutionDiff({ dir, round: 1, diff: 'x', logger: createMockLogger(warnSpy) });

    expect(saved).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain(path.join(dir, 'round-1.diff'));
  });
});
