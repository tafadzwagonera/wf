/**
 * Manual smoke test: the wf-worktree skill script reviews a branch against its source branch in a throwaway worktree
 *
 * Run: nr test:manual wf-worktree-review.smoke
 *
 * Verifies:
 *   1. `review` stages exactly the branch's changes (modified, deleted, added files) against the merge-base
 *   2. `review` runs `wf issue:review -s` from a worktree at `$TMPDIR/wf-worktree-review-<name>/<repo-name>` as the
 *      anchor `-r`, so wf's artifact folder and pull request discovery both resolve to the real repository name,
 *      with any `wf.config.*` beside the repo copied beside the worktree for shared base configs
 *   3. `review` defaults the output name to `review-<branch>-review.<format>` and honours `-f` and `-o`; with `-k`
 *      it reports wf's own `<tracker>/<ticket>-review.<format>` artifact, not the commit-description sidecar
 *   4. `review` passes extra options to `wf issue:review` unchanged; with `-c` it writes the flat
 *      `<plan-stem>-review.<format>` artifact a custom plan expects and rejects `-c` together with `-k`
 *   5. `review` leaves the artifact in the repo's artifact folder, overwriting an earlier review
 *   6. `review` removes the worktree and its temp parent and prints the artifact's absolute path
 *   7. `review` refuses a detached HEAD, a branch with no changes, and an unknown source branch, and picks the
 *      default source branch (develop, main, master or origin/HEAD's branch) whose tip is closest to the branch
 *   8. `review` removes the worktree when `wf issue:review` fails and rejects an absolute `-o`
 *
 * Wire up: builds a throwaway git repo under a temp repos dir, with WF_HOME and WF_REPOS_DIR pointed at
 * temp folders, and puts a stub `wf` first on PATH that records its arguments, captures the staged diff,
 * and writes the `-o` file where the real command would. No AI provider is called.
 * Teardown: removes the temp folders.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const scriptPath = path.join(projectRoot, 'src', 'skills', 'content', 'wf-worktree', 'wf-worktree.sh');
const BRANCH = 'feature/sample';
const BRANCH_NAME = 'feature-sample';

interface Sandbox {
  readonly root: string;
  readonly reposDir: string;
  readonly wfHome: string;
  readonly binDir: string;
  readonly tmpDir: string;
  readonly repo: string;
  readonly repoArtifacts: string;
  readonly stubLog: string;
}

interface ScriptResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly output: string;
}

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'smoke',
  GIT_AUTHOR_EMAIL: 'smoke@example.com',
  GIT_COMMITTER_NAME: 'smoke',
  GIT_COMMITTER_EMAIL: 'smoke@example.com',
};

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf-8' }).trim();

const stubWf = `#!/bin/sh
set -eu
printf '%s\\n' "$@" > "$WF_STUB_LOG"
git diff --staged --name-status > "$WF_STUB_LOG.diff"
[ ! -f ../wf.config.base.js ] || echo base-present > "$WF_STUB_LOG.base"
[ "\${WF_STUB_FAIL:-}" != "1" ] || { echo "stub failure" >&2; exit 1; }
output=""
ticket=""
format="md"
while [ $# -gt 0 ]; do
  [ "$1" != "-o" ] || output="$2"
  [ "$1" != "-k" ] || ticket="$2"
  [ "$1" != "-f" ] || format="$2"
  shift
done
[ -n "$output" ] || output="jira/$ticket-review.$format"
target="$WF_HOME/$(basename "$PWD")/$output"
mkdir -p "$(dirname "$target")"
echo "stub review" > "$target"
[ -z "$ticket" ] || echo '{}' > "$WF_HOME/$(basename "$PWD")/jira/$ticket-review.commit-description.json"
echo "$target"
`;

const buildScriptEnv = (sandbox: Sandbox, env: Record<string, string>): Record<string, string | undefined> => ({
  ...gitEnv,
  ...env,
  PATH: `${sandbox.binDir}:${process.env.PATH ?? ''}`,
  TMPDIR: sandbox.tmpDir,
  WF_HOME: sandbox.wfHome,
  WF_REPOS_DIR: sandbox.reposDir,
  WF_STUB_LOG: sandbox.stubLog,
});

const worktreeFor = (sandbox: Sandbox, name: string): string => path.join(sandbox.tmpDir, `wf-worktree-review-${name}`, 'sample');

const runScript = (sandbox: Sandbox, env: Record<string, string>, ...args: string[]): ScriptResult => {
  const result = spawnSync('sh', [scriptPath, 'review', ...args], {
    cwd: sandbox.root,
    env: buildScriptEnv(sandbox, env),
    encoding: 'utf-8',
  });
  return { status: result.status, stdout: result.stdout, output: `${result.stdout}${result.stderr}` };
};

const seedRepo = (repo: string): void => {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo, 'kept.txt'), 'kept\n');
  fs.writeFileSync(path.join(repo, 'removed.txt'), 'removed\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'wf.config.*\nverification.policy.json\n');
  fs.writeFileSync(path.join(repo, 'wf.config.ts'), 'export default {};\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
};

const seedDevelop = (repo: string): void => {
  git(repo, 'checkout', '-q', '-b', 'develop');
  fs.writeFileSync(path.join(repo, 'develop.txt'), 'on develop before the branch was cut\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'develop');
};

const seedBranchAndLaterMaster = (repo: string): void => {
  git(repo, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(repo, 'kept.txt'), 'kept and changed\n');
  fs.rmSync(path.join(repo, 'removed.txt'));
  fs.writeFileSync(path.join(repo, 'added.txt'), 'added\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feature');
  git(repo, 'checkout', '-q', 'master');
  fs.writeFileSync(path.join(repo, 'later.txt'), 'landed on master after the branch was cut\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'later');
  git(repo, 'checkout', '-q', BRANCH);
};

const sandboxPaths = (root: string): Sandbox => {
  const reposDir = path.join(root, 'Projects');
  const wfHome = path.join(root, '.wf');
  return {
    root,
    reposDir,
    wfHome,
    binDir: path.join(root, 'bin'),
    tmpDir: path.join(root, 'tmp'),
    repo: path.join(reposDir, 'sample'),
    repoArtifacts: path.join(wfHome, 'sample'),
    stubLog: path.join(root, 'stub.log'),
  };
};

const createSandbox = (): Sandbox => {
  const sandbox = sandboxPaths(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-worktree-review-smoke-'))));
  fs.mkdirSync(sandbox.binDir, { recursive: true });
  fs.mkdirSync(sandbox.tmpDir, { recursive: true });
  fs.writeFileSync(path.join(sandbox.binDir, 'wf'), stubWf, { mode: 0o755 });
  seedRepo(sandbox.repo);
  seedDevelop(sandbox.repo);
  seedBranchAndLaterMaster(sandbox.repo);
  fs.writeFileSync(path.join(sandbox.reposDir, 'wf.config.base.js'), 'module.exports = {};\n');
  return sandbox;
};

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) {
    pass(message);
    return;
  }
  fail(message, detail);
};

const readStubArgs = (sandbox: Sandbox): string[] =>
  fs.readFileSync(sandbox.stubLog, 'utf-8').trim().split('\n');

const checkStagedDiff = (sandbox: Sandbox): void => {
  const diff = fs.readFileSync(`${sandbox.stubLog}.diff`, 'utf-8').trim().split('\n').sort();
  check(
    diff.join(',') === ['A\tadded.txt', 'D\tremoved.txt', 'M\tkept.txt'].join(','),
    'review stages only the branch changes against the merge-base',
    diff.join(' '),
  );
};

const checkDefaultRun = (sandbox: Sandbox): void => {
  const { status, stdout, output } = runScript(sandbox, {}, 'sample', '--skip-verification');
  const expected = path.join(sandbox.repoArtifacts, `review-${BRANCH_NAME}-review.md`);
  check(status === 0, 'review exits 0 when the stub review succeeds', output);
  check(
    output.includes('reviewing feature/sample against develop'),
    'review picks the source branch whose tip is closest to the branch (develop over master)',
    output,
  );
  checkStagedDiff(sandbox);
  check(fs.existsSync(`${sandbox.stubLog}.base`), 'review copies wf.config.* from beside the repo to beside the worktree');
  checkDefaultRunArgs(sandbox);
  checkDefaultRunCleanup(sandbox, expected, stdout, output);
};

const checkDefaultRunArgs = (sandbox: Sandbox): void => {
  const args = readStubArgs(sandbox);
  check(
    args.slice(0, 4).join(' ') === `issue:review -s -r ${worktreeFor(sandbox, BRANCH_NAME)}`,
    'review runs wf issue:review silently with a worktree named after the repo as the anchor',
    args.join(' '),
  );
  check(args.includes('--skip-verification'), 'review passes extra options through to wf issue:review', args.join(' '));
  check(
    args.includes(`review-${BRANCH_NAME}-review.md`),
    'review defaults the output name to review-<branch>-review.md',
    args.join(' '),
  );
};

const checkDefaultRunCleanup = (sandbox: Sandbox, expected: string, stdout: string, output: string): void => {
  check(fs.existsSync(expected), 'review leaves the artifact in the repo artifact folder');
  check(stdout.trim().endsWith(`review artifact: ${expected}`), 'review prints the artifact path in the repo folder', output);
  check(!fs.existsSync(path.dirname(worktreeFor(sandbox, BRANCH_NAME))), 'review removes the temp worktree parent');
  check(git(sandbox.repo, 'worktree', 'list').split('\n').length === 1, 'review leaves only the main checkout');
  check(git(sandbox.repo, 'branch', '--show-current') === BRANCH, 'review leaves the main checkout on its branch');
};

const checkTicketAndFormatRun = (sandbox: Sandbox): void => {
  const { status, stdout, output } = runScript(sandbox, {}, '-k', 'PROJ-1', '-b', 'master', 'sample', '-f', 'json');
  const args = readStubArgs(sandbox);
  const expected = path.join(sandbox.repoArtifacts, 'jira', 'PROJ-1-review.json');
  check(status === 0, 'review exits 0 with a ticket key and format', output);
  check(args.includes('-k') && args.includes('PROJ-1'), 'review passes the ticket key to wf issue:review', args.join(' '));
  check(!args.includes('-o'), 'review lets wf name the ticket artifact instead of forcing -o', args.join(' '));
  check(
    args.slice(0, 6).join(' ') === `issue:review -s -r ${worktreeFor(sandbox, 'PROJ-1')} -k PROJ-1`,
    'review puts the ticket worktree under wf-review-<ticket> with the repo name so PR discovery matches',
    args.join(' '),
  );
  checkTicketArtifactMoved(sandbox, expected, stdout, output);
};

const checkTicketArtifactMoved = (sandbox: Sandbox, expected: string, stdout: string, output: string): void => {
  check(fs.existsSync(expected), 'review leaves the tracker artifact in the repo artifact folder');
  check(stdout.trim().endsWith(`review artifact: ${expected}`), 'review prints the tracker artifact path', output);
  check(!fs.existsSync(path.dirname(worktreeFor(sandbox, 'PROJ-1'))), 'review removes the ticket worktree parent');
};

const checkCustomPlanRun = (sandbox: Sandbox): void => {
  const stem = '2026-11-26-sample-plan';
  fs.writeFileSync(path.join(sandbox.repoArtifacts, `${stem}.md`), '# plan\n');
  const { status, stdout, output } = runScript(sandbox, {}, '-c', stem, 'sample');
  const args = readStubArgs(sandbox);
  const expected = path.join(sandbox.repoArtifacts, `${stem}-review.md`);
  check(status === 0, 'review exits 0 with a custom plan stem', output);
  check(!args.includes('-k'), 'review passes no ticket key for a custom plan', args.join(' '));
  check(args.includes(`${stem}-review.md`), 'review names the custom plan artifact <stem>-review.md', args.join(' '));
  check(args.includes(worktreeFor(sandbox, stem)), 'review names the worktree parent after the plan stem', args.join(' '));
  check(fs.existsSync(expected), 'review leaves the custom plan artifact in the repo artifact folder');
  check(stdout.trim().endsWith(`review artifact: ${expected}`), 'review prints the custom plan artifact path', output);
  const both = runScript(sandbox, {}, '-c', stem, '-k', 'PROJ-1', 'sample');
  check(both.status !== 0 && both.output.includes('not both'), 'review rejects -c together with -k', both.output);
};

const checkOutputOverwriteRun = (sandbox: Sandbox): void => {
  const target = path.join(sandbox.repoArtifacts, 'custom.md');
  fs.writeFileSync(target, 'older review\n');
  const { status, stdout, output } = runScript(sandbox, {}, '-o', 'custom.md', 'sample');
  check(status === 0, 'review exits 0 with -o', output);
  check(fs.readFileSync(target, 'utf-8') === 'stub review\n', 'review overwrites an earlier artifact of the same name');
  check(stdout.trim().endsWith(`review artifact: ${target}`), 'review prints the -o artifact path', output);
};

const checkRefusals = (sandbox: Sandbox): void => {
  const unknownBase = runScript(sandbox, {}, '-b', 'nope', 'sample');
  check(
    unknownBase.status !== 0 && unknownBase.output.includes('not found'),
    'review refuses an unknown source branch',
    unknownBase.output,
  );
  const onBase = runScript(sandbox, {}, '-b', BRANCH, 'sample');
  check(
    onBase.status !== 0 && onBase.output.includes('source branch'),
    'review refuses when the branch is its own source',
    onBase.output,
  );
};

const checkCheckoutRefusals = (sandbox: Sandbox): void => {
  git(sandbox.repo, 'checkout', '-q', '-b', 'empty', 'develop');
  const noChanges = runScript(sandbox, {}, 'sample');
  check(
    noChanges.status !== 0 && noChanges.output.includes('no changes'),
    'review refuses a branch with no changes',
    noChanges.output,
  );
  check(!fs.existsSync(path.dirname(worktreeFor(sandbox, 'empty'))), 'review removes the worktree after refusing');
  git(sandbox.repo, 'checkout', '-q', '--detach');
  const detached = runScript(sandbox, {}, 'sample');
  check(detached.status !== 0 && detached.output.includes('detached'), 'review refuses a detached HEAD', detached.output);
  git(sandbox.repo, 'checkout', '-q', BRANCH);
};

const checkAbsoluteOutputRejected = (sandbox: Sandbox): void => {
  const { status, output } = runScript(sandbox, {}, '-o', '/tmp/review.md', 'sample');
  check(status !== 0 && output.includes('relative'), 'review rejects an absolute -o path', output);
};

const checkFailedReviewCleansUp = (sandbox: Sandbox): void => {
  const { status, output } = runScript(sandbox, { WF_STUB_FAIL: '1' }, 'sample');
  check(status !== 0 && output.includes('wf issue:review failed'), 'review fails when wf issue:review fails', output);
  check(!fs.existsSync(path.dirname(worktreeFor(sandbox, BRANCH_NAME))), 'review removes the worktree when wf issue:review fails');
  check(output.includes(sandbox.repoArtifacts), 'review says where to look for partial artifacts', output);
};

const runScenarios = (sandbox: Sandbox): void => {
  checkDefaultRun(sandbox);
  checkTicketAndFormatRun(sandbox);
  checkCustomPlanRun(sandbox);
  checkOutputOverwriteRun(sandbox);
  checkRefusals(sandbox);
  checkCheckoutRefusals(sandbox);
  checkAbsoluteOutputRejected(sandbox);
  checkFailedReviewCleansUp(sandbox);
};

const main = async (): Promise<void> => {
  console.log('\nwf-worktree skill script: review\n');
  const sandbox = createSandbox();
  try {
    runScenarios(sandbox);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
  summarise(counts);
};

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
