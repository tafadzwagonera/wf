import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveWorktreeSourceRepoName } from './resolve-worktree-source-repo';

describe('resolveWorktreeSourceRepoName', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-worktree-source-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeGitFile = (dir: string, gitdir: string): void => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${gitdir}\n`);
  };

  it('returns the folder name of the repo a worktree was cut from', () => {
    const worktreeDir = path.join(tmpDir, 'wf-feature');
    writeGitFile(worktreeDir, path.join(tmpDir, 'wf', '.git', 'worktrees', 'wf-feature'));

    expect(resolveWorktreeSourceRepoName(worktreeDir)).toBe('wf');
  });

  it('resolves a relative gitdir against the worktree folder', () => {
    const worktreeDir = path.join(tmpDir, 'wf-feature');
    writeGitFile(worktreeDir, '../wf/.git/worktrees/wf-feature');

    expect(resolveWorktreeSourceRepoName(worktreeDir)).toBe('wf');
  });

  it('returns undefined for a regular checkout whose .git is a folder', () => {
    const repoDir = path.join(tmpDir, 'wf');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });

    expect(resolveWorktreeSourceRepoName(repoDir)).toBeUndefined();
  });

  it('returns undefined for a submodule checkout', () => {
    const moduleDir = path.join(tmpDir, 'sub');
    writeGitFile(moduleDir, path.join(tmpDir, 'wf', '.git', 'modules', 'sub'));

    expect(resolveWorktreeSourceRepoName(moduleDir)).toBeUndefined();
  });

  it('returns undefined when the folder has no .git entry', () => {
    expect(resolveWorktreeSourceRepoName(tmpDir)).toBeUndefined();
  });
});
