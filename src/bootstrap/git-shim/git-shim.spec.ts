import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTempDir } from '../../common/testing/temp-dir';

const shimPath = path.resolve(__dirname, 'git');
const trailerError = 'wf: git commit message contains a trailer';
const attribution = 'Co-Authored-By: X <x@y.z>';

const pathWithoutShim = (process.env.PATH ?? '')
  .split(path.delimiter)
  .filter(entry => entry !== path.dirname(shimPath) && !entry.includes(path.join('.wf', 'bin', 'git-shim')))
  .join(path.delimiter);

const gitEnv = {
  ...process.env,
  PATH: pathWithoutShim,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};

describe('git shim commit message checks', () => {
  let repoDir: string;

  const runShim = (args: string[], cwd = repoDir, input?: string) =>
    spawnSync(shimPath, args, { cwd, env: gitEnv, encoding: 'utf8', input });

  const commitCount = (): number => {
    const result = spawnSync('git', ['rev-list', '--count', '--all'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git rev-list --count --all failed: ${result.stderr}`);
    return Number.parseInt(result.stdout.trim(), 10);
  };

  const writeSubFile = (name: string, content: string): void => {
    fs.mkdirSync(path.join(repoDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'sub', name), content);
  };

  beforeEach(() => {
    repoDir = createTempDir('git-shim');
    execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv });
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, env: gitEnv });
  });

  describe('rejects commits that carry attribution trailers', () => {
    it.each([
      ['a final-paragraph trailer', ['commit', '-m', 's', '-m', attribution]],
      ['a middle-paragraph trailer', ['commit', '-m', 's', '-m', attribution, '-m', 'Details']],
      ['a lower-case middle-paragraph trailer', ['commit', '-m', 's', '-m', 'co-authored-by: X <x@y.z>', '-m', 'Details']],
      ['a middle-paragraph Signed-off-by', ['commit', '-m', 's', '-m', 'Signed-off-by: X <x@y.z>', '-m', 'Details']],
    ])('%s', (_label, args) => {
      const result = runShim(args);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(trailerError);
      expect(commitCount()).toBe(0);
    });

    it('reads a relative -F path against the global -C directory', () => {
      writeSubFile('msg.txt', `subj\n\n${attribution}\n`);
      const result = runShim(['-C', 'sub', 'commit', '-F', 'msg.txt']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(trailerError);
      expect(commitCount()).toBe(0);
    });

    it('chains repeated global -C directories', () => {
      writeSubFile('msg.txt', `subj\n\n${attribution}\n`);
      const result = runShim(['-C', repoDir, '-C', 'sub', 'commit', '-F', 'msg.txt'], path.dirname(repoDir));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(trailerError);
      expect(commitCount()).toBe(0);
    });
  });

  describe('rejects unsupported commit options with an accurate reason', () => {
    it('fails when a named -F file cannot be read', () => {
      const result = runShim(['commit', '-F', 'missing.txt']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('wf: git commit message file missing.txt could not be read');
      expect(commitCount()).toBe(0);
    });

    it('names --no-edit as blocked without blaming --no-verify', () => {
      const result = runShim(['commit', '--no-edit']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('wf: git commit --no-edit is blocked');
      expect(result.stderr).not.toContain('--no-verify is blocked');
      expect(commitCount()).toBe(0);
    });

    it('blocks an abbreviation of --no-verify', () => {
      const result = runShim(['commit', '--no-verif', '-m', 's']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('wf: git commit --no-verify is blocked');
      expect(commitCount()).toBe(0);
    });
  });

  describe('rejects abbreviated long options', () => {
    const expectRejected = (args: string[], stderrText: string, expectedCount = 0): void => {
      const result = runShim(args);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(stderrText);
      expect(commitCount()).toBe(expectedCount);
    };

    it('rejects --mess carrying a trailer', () => {
      expectRejected(['commit', '--mess', 's', '--mess', attribution], trailerError);
    });

    it('rejects --trai= trailers', () => {
      expectRejected(['commit', '-m', 's', '--trai=Co-authored-by:x'], 'contains a trailer (--trailer)');
    });

    it.each([
      ['--fil <file>', ['commit', '--fil', 'msg.txt']],
      ['--fil=<file>', ['commit', '--fil=msg.txt']],
    ])('rejects %s holding a trailer', (_label, args) => {
      fs.writeFileSync(path.join(repoDir, 'msg.txt'), `subject\n\n${attribution}\n`);
      expectRejected(args, trailerError);
    });

    it('rejects --sig', () => {
      expectRejected(['commit', '--sig', '-m', 's'], 'Signed-off-by from --signoff');
    });

    it.each(['--amend', '--only'])('blocks %s as a wf-managed option', option => {
      expectRejected(['commit', option, '-m', 's'], `wf: git commit ${option} is blocked`);
    });

    it.each(['--reu', '--ree'])('rejects %s=<sha> reusing a trailer message', option => {
      spawnSync('git', ['commit', '-m', `subject\n\n${attribution}`], { cwd: repoDir, env: gitEnv });
      const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' }).stdout.trim();
      fs.writeFileSync(path.join(repoDir, 'b.txt'), 'b');
      execFileSync('git', ['add', 'b.txt'], { cwd: repoDir, env: gitEnv });
      const before = commitCount();
      expectRejected(['commit', `${option}=${sha}`], trailerError, before);
    });

    it('commits a clean --mess message', () => {
      const result = runShim(['commit', '--mess', 'plain subject']);
      expect(result.status).toBe(0);
      expect(commitCount()).toBe(1);
    });

    it.each(['--auth', '--au'])('commits %s whose dash-leading value is not read as a commit option', option => {
      const result = runShim(['commit', option, '-s X <x@y.z>', '-m', 'plain subject']);
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain('Signed-off-by');
      expect(commitCount()).toBe(1);
      const author = spawnSync('git', ['log', '-1', '--format=%an'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' })
        .stdout.trim();
      expect(author).toBe('-s X');
    });
  });

  describe('checks messages reused by fixup and squash', () => {
    const headSha = (): string =>
      spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' }).stdout.trim();

    const stageNewFile = (name: string): void => {
      fs.writeFileSync(path.join(repoDir, name), name);
      execFileSync('git', ['add', name], { cwd: repoDir, env: gitEnv });
    };

    const expectRejected = (args: string[], before: number): void => {
      const result = runShim(args);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(trailerError);
      expect(commitCount()).toBe(before);
    };

    let trailerSha: string;
    let before: number;

    beforeEach(() => {
      spawnSync('git', ['commit', '-m', `subject\n\n${attribution}`], { cwd: repoDir, env: gitEnv });
      trailerSha = headSha();
      stageNewFile('b.txt');
      before = commitCount();
    });

    it.each([
      ['--fixup=amend:<sha>', (sha: string) => ['commit', `--fixup=amend:${sha}`]],
      ['--fixup reword:<sha>', (sha: string) => ['commit', '--fixup', `reword:${sha}`]],
      ['--fix=amend:<sha>', (sha: string) => ['commit', `--fix=amend:${sha}`]],
      ['-C <sha>', (sha: string) => ['commit', '-C', sha]],
      ['--reuse-message <sha>', (sha: string) => ['commit', '--reuse-message', sha]],
    ])('rejects %s pointing at a trailer commit', (_label, buildArgs) => {
      expectRejected(buildArgs(trailerSha), before);
    });

    it.each([
      ['--squash=<sha>', (sha: string) => ['commit', `--squash=${sha}`, '-m', 'extra']],
      ['--squash <sha>', (sha: string) => ['commit', '--squash', sha, '-m', 'extra']],
      ['--squ=<sha>', (sha: string) => ['commit', `--squ=${sha}`, '-m', 'extra']],
    ])('accepts %s pointing at a trailer commit because git copies only its subject', (_label, buildArgs) => {
      const result = runShim(buildArgs(trailerSha));
      expect(result.status).toBe(0);
      expect(commitCount()).toBe(before + 1);
      const body = spawnSync('git', ['log', '-1', '--format=%B'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' })
        .stdout;
      expect(body).toContain('squash! subject');
      expect(body).not.toContain('Co-Authored-By');
    });

    it('rejects a trailer message read from stdin with -F -', () => {
      const result = runShim(['commit', '-F', '-'], repoDir, `subject\n\n${attribution}\n`);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(trailerError);
      expect(commitCount()).toBe(before);
    });

    it('accepts --squash pointing at a clean commit', () => {
      execFileSync('git', ['commit', '-m', 'clean subject'], { cwd: repoDir, env: gitEnv });
      const cleanSha = headSha();
      stageNewFile('c.txt');
      const countBefore = commitCount();
      const result = runShim(['commit', `--squash=${cleanSha}`, '-m', 'extra']);
      expect(result.status).toBe(0);
      expect(commitCount()).toBe(countBefore + 1);
    });

    it('accepts a clean message read from stdin with -F -', () => {
      const result = runShim(['commit', '-F', '-'], repoDir, 'plain stdin subject\n');
      expect(result.status).toBe(0);
      const subject = spawnSync('git', ['log', '-1', '--format=%s'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' });
      expect(subject.stdout.trim()).toBe('plain stdin subject');
    });
  });

  describe('falls back when interpret-trailers fails', () => {
    const interpretTrailersWarning = 'wf: git interpret-trailers failed; only Co-Authored-By and Signed-off-by lines were checked';

    const writeFailingInterpretTrailersGit = (): string => {
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        cwd: repoDir,
        env: gitEnv,
        encoding: 'utf8',
      }).trim();
      const fakeGitPath = path.join(createTempDir('git-shim-fake-git'), 'git');
      fs.writeFileSync(fakeGitPath, `#!/bin/sh\n[ "$1" = interpret-trailers ] && exit 3\nexec ${realGit} "$@"\n`, {
        mode: 0o755,
      });
      return fakeGitPath;
    };

    const runWithFailingInterpretTrailers = (args: string[]) =>
      spawnSync(shimPath, args, {
        cwd: repoDir,
        env: { ...gitEnv, WF_REAL_GIT: writeFailingInterpretTrailersGit() },
        encoding: 'utf8',
      });

    it('warns and still rejects a Co-Authored-By line', () => {
      const result = runWithFailingInterpretTrailers(['commit', '-m', 's', '-m', attribution]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(interpretTrailersWarning);
      expect(result.stderr).toContain(trailerError);
      expect(commitCount()).toBe(0);
    });

    it('warns and commits a trailer the attribution check does not match', () => {
      const result = runWithFailingInterpretTrailers(['commit', '-m', 's', '-m', 'Reviewed-by-bot: tool']);
      expect(result.status).toBe(0);
      expect(commitCount()).toBe(1);
      expect(result.stderr).toContain(interpretTrailersWarning);
      const body = spawnSync('git', ['log', '-1', '--format=%B'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' });
      expect(body.stdout).toContain('Reviewed-by-bot: tool');
    });
  });

  describe('accepts clean commits', () => {
    it('commits a conventional subject', () => {
      const result = runShim(['commit', '-m', 'feat(x): Add y']);
      expect(result.status).toBe(0);
      expect(commitCount()).toBe(1);
    });

    it('commits a body that only mentions the trailer key mid-line', () => {
      const result = runShim(['commit', '-m', 's', '-m', 'See Co-Authored-By: docs for the rule']);
      expect(result.status).toBe(0);
      expect(commitCount()).toBe(1);
    });

    it('commits with a clean relative -F file under global -C', () => {
      writeSubFile('msg.txt', 'subj\n');
      const result = runShim(['-C', 'sub', 'commit', '-F', 'msg.txt']);
      expect(result.status).toBe(0);
      expect(commitCount()).toBe(1);
    });

    it('commits a ticket-key subject', () => {
      const result = runShim(['commit', '-m', 'PROJ-42: Add thing']);
      expect(result.status).toBe(0);
      expect(commitCount()).toBe(1);
    });
  });
});
