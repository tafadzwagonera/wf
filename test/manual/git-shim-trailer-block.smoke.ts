import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { buildGitShimEnvOverrides } from '../../src/common/utils/git-shim-path';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const TRAILER_ERROR = 'wf: git commit message contains a trailer';
const INTERPRET_TRAILERS_WARNING = 'wf: git interpret-trailers failed; only Co-Authored-By and Signed-off-by lines were checked';
const claudeTrailer = 'Co-Authored-By: Claude <a@b.c>';
const otherTrailer = 'Co-Authored-By: X <x@y.z>';

type GitCall = { args: string[]; input?: string };

function makeRepo(): { dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-shim-trailer-test-'));
  const run = (cmd: string) => execSync(cmd, { cwd: dir, encoding: 'utf-8', stdio: 'pipe' }).trim();
  run('git init');
  run('git config user.email "test@example.com"');
  run('git config user.name "Test"');
  run('git config commit.gpgsign false');
  fs.writeFileSync(path.join(dir, 'file.txt'), 'hello');
  run('git add file.txt');
  return { dir };
}

function runGit(call: GitCall, dir: string, env: NodeJS.ProcessEnv): { status: number; stderr: string } {
  const result = spawnSync('git', call.args, { cwd: dir, env, encoding: 'utf-8', input: call.input });
  return { status: result.status ?? 1, stderr: result.stderr ?? '' };
}

function commitCount(dir: string): number {
  const result = spawnSync('git', ['rev-list', '--count', '--all'], { cwd: dir, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git rev-list --count --all failed: ${result.stderr}`);
  return Number.parseInt(result.stdout.trim(), 10);
}

function stageNewFile(dir: string, name: string): void {
  fs.writeFileSync(path.join(dir, name), name);
  execSync(`git add ${name}`, { cwd: dir, encoding: 'utf-8', stdio: 'pipe' });
}

function assertRejected(
  label: string,
  call: GitCall,
  dir: string,
  env: NodeJS.ProcessEnv,
  expectedStderr = TRAILER_ERROR,
): void {
  const before = commitCount(dir);
  const result = runGit(call, dir, env);
  const unchanged = commitCount(dir) === before;
  const matched = result.status !== 0 && result.stderr.includes(expectedStderr);
  assert(`${label} is rejected`, matched && unchanged, `status=${result.status} stderr=${result.stderr}`);
}

function assertAccepted(label: string, call: GitCall, dir: string, env: NodeJS.ProcessEnv): void {
  const before = commitCount(dir);
  stageNewFile(dir, `f-${before}.txt`);
  const result = runGit(call, dir, env);
  assert(`${label} succeeds`, result.status === 0 && commitCount(dir) === before + 1, result.stderr);
}

function messageCases(dir: string, trailerFile: string): [string, GitCall][] {
  return [
    ['-m subject -m trailer', { args: ['commit', '-m', 'subject', '-m', claudeTrailer] }],
    ['-m s -m body -m trailer', { args: ['commit', '-m', 's', '-m', 'body', '-m', otherTrailer] }],
    ['--message= with trailing paragraph', { args: ['commit', `--message=subject\n\n${otherTrailer}`] }],
    ['-am subj -m trailer', { args: ['commit', '-am', 'subj', '-m', otherTrailer] }],
    ['-F <file>', { args: ['commit', '-F', trailerFile] }],
    ['--file=<file>', { args: ['commit', `--file=${trailerFile}`] }],
    ['unknown trailer key', { args: ['commit', '-m', 's', '-m', 'Reviewed-by-bot: tool'] }],
    ['global -C <dir> commit with trailer', { args: ['-C', dir, 'commit', '-m', 's', '-m', otherTrailer] }],
  ];
}

function optionCases(): [string, GitCall][] {
  return [
    ['--trailer', { args: ['commit', '-m', 's', '--trailer', otherTrailer] }],
    ['--trailer=', { args: ['commit', '-m', 's', `--trailer=${otherTrailer}`] }],
    ['--mess abbreviation', { args: ['commit', '--mess', 's', '--mess', otherTrailer] }],
    ['--trai= abbreviation', { args: ['commit', '-m', 's', `--trai=${otherTrailer}`] }],
    ['-s', { args: ['commit', '-m', 's', '-s'] }],
    ['--signoff', { args: ['commit', '-m', 's', '--signoff'] }],
    ['-sm', { args: ['commit', '-sm', 's'] }],
    ['-amsubject -m trailer', { args: ['commit', '-amsubject', '-m', otherTrailer] }],
  ];
}

function flagAndReuseCases(trailerSha: string): [string, GitCall][] {
  return [
    ...optionCases(),
    ['-F - from stdin', { args: ['commit', '-F', '-'], input: `subject\n\n${otherTrailer}\n` }],
    ['-C <sha>', { args: ['commit', '-C', trailerSha] }],
    ['--fixup=amend:<sha>', { args: ['commit', `--fixup=amend:${trailerSha}`] }],
    ['--fixup reword:<sha>', { args: ['commit', '--fixup', `reword:${trailerSha}`] }],
    ['--reuse-message=<sha>', { args: ['commit', `--reuse-message=${trailerSha}`] }],
  ];
}

function assertRejectedMessages(dir: string, env: NodeJS.ProcessEnv, trailerSha: string): void {
  const trailerFile = path.join(dir, '..', `${path.basename(dir)}-msg.txt`);
  fs.writeFileSync(trailerFile, `subject\n\n${otherTrailer}\n`);
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'msg.txt'), `subject\n\n${otherTrailer}\n`);
  const cases = [...messageCases(dir, trailerFile), ...flagAndReuseCases(trailerSha)];
  for (const [label, call] of cases) assertRejected(label, call, dir, env);
  const middle = ['commit', '-m', 's', '-m', otherTrailer, '-m', 'Details'];
  assertRejected('middle-paragraph Co-Authored-By', { args: middle }, dir, env);
  assertRejected('global -C sub with relative -F', { args: ['-C', 'sub', 'commit', '-F', 'msg.txt'] }, dir, env);
  assertRejected('missing -F file', { args: ['commit', '-F', 'missing.txt'] }, dir, env, 'could not be read');
  fs.rmSync(trailerFile, { force: true });
  fs.rmSync(path.join(dir, 'sub'), { recursive: true, force: true });
}

function assertStdinMessageStored(dir: string, env: NodeJS.ProcessEnv): void {
  assertAccepted('-F - from stdin', { args: ['commit', '-F', '-'], input: 'stdin subject\n' }, dir, env);
  const subject = spawnSync('git', ['log', '-1', '--format=%s'], { cwd: dir, encoding: 'utf-8' }).stdout.trim();
  assert('-F - stores the stdin message', subject === 'stdin subject', subject);
}

function assertSquashAccepted(dir: string, env: NodeJS.ProcessEnv, trailerSha: string): void {
  const cleanSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf-8' }).stdout.trim();
  assertAccepted('--squash=<clean sha>', { args: ['commit', `--squash=${cleanSha}`, '-m', 'extra'] }, dir, env);
  assertAccepted('--squash=<trailer sha>', { args: ['commit', `--squash=${trailerSha}`, '-m', 'extra'] }, dir, env);
  const body = spawnSync('git', ['log', '-1', '--format=%B'], { cwd: dir, encoding: 'utf-8' }).stdout;
  const storesOnlySubject = body.includes('squash! src') && !body.includes('Co-Authored-By');
  assert('--squash stores only the squash! subject', storesOnlySubject, body);
}

function assertAcceptedMessages(dir: string, env: NodeJS.ProcessEnv, trailerSha: string): void {
  assertAccepted('plain subject', { args: ['commit', '-m', 'plain subject'] }, dir, env);
  assertAccepted('--mess plain subject', { args: ['commit', '--mess', 'plain subject'] }, dir, env);
  assertAccepted('conventional subject', { args: ['commit', '-m', 'feat(x): y'] }, dir, env);
  assertAccepted('-m "-n in message"', { args: ['commit', '-m', '-n in message'] }, dir, env);
  const prose = { args: ['commit', '-m', 's', '-m', 'See Co-Authored-By: docs for the rule'] };
  assertAccepted('prose mention of Co-Authored-By', prose, dir, env);
  assertAccepted('-amnew feature', { args: ['commit', '-amnew feature'] }, dir, env);
  assertAccepted('-uno', { args: ['commit', '-uno', '-m', 'untracked off'] }, dir, env);
  assertStdinMessageStored(dir, env);
  assertSquashAccepted(dir, env, trailerSha);
  const log = runGit({ args: ['log', '--oneline'] }, dir, env);
  assert('log --oneline succeeds', log.status === 0, log.stderr);
}

function writeFailingInterpretTrailersStub(baseEnv: NodeJS.ProcessEnv, shimEnv: NodeJS.ProcessEnv): string {
  const realGit = shimEnv.WF_REAL_GIT ?? execSync('command -v git', { env: baseEnv, encoding: 'utf-8' }).trim();
  const stubPath = path.join(os.tmpdir(), `wf-shim-stub-${process.pid}.sh`);
  const script = `#!/bin/sh\n[ "$1" = interpret-trailers ] && exit 3\nexec ${realGit} "$@"\n`;
  fs.writeFileSync(stubPath, script, { mode: 0o755 });
  return stubPath;
}

interface FailingInterpretTrailersOptions {
  dir: string;
  baseEnv: NodeJS.ProcessEnv;
  shimEnv: NodeJS.ProcessEnv;
  trailer: string;
}

function commitWithFailingInterpretTrailers(
  options: FailingInterpretTrailersOptions,
): { status: number; stderr: string; committed: boolean } {
  const { dir, baseEnv, shimEnv, trailer } = options;
  const before = commitCount(dir);
  stageNewFile(dir, `f-${before}.txt`);
  const stubPath = writeFailingInterpretTrailersStub(baseEnv, shimEnv);
  try {
    const env = { ...shimEnv, WF_REAL_GIT: stubPath };
    const result = runGit({ args: ['commit', '-m', 's', '-m', trailer] }, dir, env);
    return { ...result, committed: commitCount(dir) === before + 1 };
  } finally {
    fs.rmSync(stubPath, { force: true });
  }
}

function assertInterpretTrailersFailsOpen(options: Omit<FailingInterpretTrailersOptions, 'trailer'>): void {
  const result = commitWithFailingInterpretTrailers({ ...options, trailer: 'Reviewed-by-bot: tool' });
  assert(
    'interpret-trailers failure warns and fails open',
    result.status === 0 && result.committed && result.stderr.includes(INTERPRET_TRAILERS_WARNING),
    `status=${result.status} stderr=${result.stderr}`,
  );
}

function assertInterpretTrailersFailureRejectsAttribution(
  options: Omit<FailingInterpretTrailersOptions, 'trailer'>,
): void {
  const result = commitWithFailingInterpretTrailers({ ...options, trailer: otherTrailer });
  const rejectedWithWarning = [TRAILER_ERROR, INTERPRET_TRAILERS_WARNING].every(text => result.stderr.includes(text));
  assert(
    'interpret-trailers failure still rejects Co-Authored-By',
    result.status !== 0 && !result.committed && rejectedWithWarning,
    `status=${result.status} stderr=${result.stderr}`,
  );
}

function assertInterpretTrailersFailureWarns(
  dir: string,
  baseEnv: NodeJS.ProcessEnv,
  shimEnv: NodeJS.ProcessEnv,
): void {
  assertInterpretTrailersFailsOpen({ dir, baseEnv, shimEnv });
  assertInterpretTrailersFailureRejectsAttribution({ dir, baseEnv, shimEnv });
}

function buildShimEnv(): { baseEnv: NodeJS.ProcessEnv; shimEnv: NodeJS.ProcessEnv } {
  const cleanPath = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(entry => !entry.includes(path.join('.wf', 'bin', 'git-shim')))
    .join(path.delimiter);
  withEnv({ PATH: cleanPath });
  const baseEnv = { ...process.env };
  withEnv(buildGitShimEnvOverrides(baseEnv));
  return { baseEnv, shimEnv: { ...process.env } };
}

function seedTrailerCommit(dir: string, baseEnv: NodeJS.ProcessEnv, shimEnv: NodeJS.ProcessEnv): string {
  runGit({ args: ['commit', '-m', 'initial'] }, dir, shimEnv);
  stageNewFile(dir, 'trailer-src.txt');
  runGit({ args: ['commit', '-m', 'src', '-m', otherTrailer] }, dir, baseEnv);
  const sha = execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf-8' }).trim();
  stageNewFile(dir, 'staged.txt');
  return sha;
}

async function main(): Promise<void> {
  const { baseEnv, shimEnv } = buildShimEnv();
  const { dir } = makeRepo();
  try {
    const trailerSha = seedTrailerCommit(dir, baseEnv, shimEnv);
    assertRejectedMessages(dir, shimEnv, trailerSha);
    assertAcceptedMessages(dir, shimEnv, trailerSha);
    assertInterpretTrailersFailureWarns(dir, baseEnv, shimEnv);
  } finally {
    restoreEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  summarise(counts);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
