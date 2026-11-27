/**
 * Manual smoke test: the wf-worktree skill script creates and finishes a worktree for a plan or ticket
 *
 * Run: nr test:manual wf-worktree-script.smoke
 *
 * Verifies:
 *   1. `start` creates `<repo>-<name>` beside the repo on a new branch named `<name>`
 *   2. `start` copies wf.config.* and verification.policy.json into the worktree
 *   3. `start` creates the worktree's wf artifact folder under WF_HOME
 *   4. `start` resolves a bare repo name through WF_REPOS_DIR
 *   5. `start` prints a `-c` hint when `~/.wf/<repo>/<name>.md` exists, else a `-k` hint, with `-a` filled in
 *      from `start -a <action>` and rejected when it is not feature, fix or investigate
 *   6. `finish` refuses while the worktree has uncommitted changes
 *   7. `finish` moves flat and tracker-nested artifacts into the repo's artifact folder
 *   8. `finish` merges the branch, removes the worktree and deletes the branch
 *   9. `finish` refuses to overwrite an artifact that already exists in the repo's folder
 *
 * Wire up: builds a throwaway git repo under a temp repos dir, with WF_HOME and WF_REPOS_DIR
 * pointed at temp folders so nothing touches ~/.wf or ~/Projects. The repo has no
 * package.json, so no dependency install runs. Runs once with a custom plan stem and once
 * with a ticket key.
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
const PLAN_STEM = '2026-11-26-sample-plan';
const TICKET_KEY = 'PROJ-1';

interface Sandbox {
  readonly root: string;
  readonly reposDir: string;
  readonly wfHome: string;
  readonly repo: string;
  readonly repoArtifacts: string;
  readonly name: string;
  readonly worktree: string;
  readonly worktreeArtifacts: string;
}

interface ScriptResult {
  readonly status: number | null;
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

const runScript = (sandbox: Sandbox, ...args: string[]): ScriptResult => {
  const result = spawnSync('sh', [scriptPath, ...args], {
    cwd: sandbox.root,
    env: { ...gitEnv, WF_HOME: sandbox.wfHome, WF_REPOS_DIR: sandbox.reposDir },
    encoding: 'utf-8',
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

const seedRepo = (repo: string): void => {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo, 'README.md'), 'sample\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'wf.config.*\nverification.policy.json\n');
  fs.writeFileSync(path.join(repo, 'wf.config.ts'), 'export default {};\n');
  fs.writeFileSync(path.join(repo, 'verification.policy.json'), '{}\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
};

const sandboxPaths = (root: string, name: string): Sandbox => {
  const reposDir = path.join(root, 'Projects');
  const wfHome = path.join(root, '.wf');
  return {
    root,
    reposDir,
    wfHome,
    repo: path.join(reposDir, 'sample'),
    repoArtifacts: path.join(wfHome, 'sample'),
    name,
    worktree: path.join(reposDir, `sample-${name}`),
    worktreeArtifacts: path.join(wfHome, `sample-${name}`),
  };
};

const createSandbox = (name: string): Sandbox => {
  const sandbox = sandboxPaths(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-worktree-smoke-')), name);
  fs.mkdirSync(sandbox.repoArtifacts, { recursive: true });
  seedRepo(sandbox.repo);
  return sandbox;
};

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) {
    pass(message);
    return;
  }
  fail(message, detail);
};

const checkStartProvisionsWorktree = (sandbox: Sandbox): void => {
  check(fs.existsSync(path.join(sandbox.worktree, 'wf.config.ts')), 'start copies wf.config.ts into the worktree');
  check(
    fs.existsSync(path.join(sandbox.worktree, 'verification.policy.json')),
    'start copies verification.policy.json into the worktree',
  );
  check(fs.existsSync(sandbox.worktreeArtifacts), 'start creates the worktree artifact folder under WF_HOME');
};

const checkStartRejectsUnknownAction = (sandbox: Sandbox): void => {
  const { status, output } = runScript(sandbox, 'start', '-a', 'bogus', 'sample', sandbox.name);
  check(status !== 0 && output.includes('action'), 'start rejects an action outside feature|fix|investigate', output);
  check(!fs.existsSync(sandbox.worktree), 'start creates nothing when the action is rejected');
};

const checkStart = (sandbox: Sandbox, expectedHint: string, ...startFlags: string[]): void => {
  const { status, output } = runScript(sandbox, 'start', ...startFlags, 'sample', sandbox.name);
  check(status === 0, 'start exits 0 when given a bare repo name resolved via WF_REPOS_DIR', output);
  check(fs.existsSync(path.join(sandbox.worktree, '.git')), 'start creates the worktree beside the repo', output);
  check(
    fs.existsSync(sandbox.worktree) && git(sandbox.worktree, 'branch', '--show-current') === sandbox.name,
    'start checks out a new branch named after the plan stem or ticket key',
  );
  checkStartProvisionsWorktree(sandbox);
  check(output.includes(expectedHint), `start prints the next command with ${expectedHint}`, output);
};

const checkFinishRefusesDirtyWorktree = (sandbox: Sandbox): void => {
  fs.writeFileSync(path.join(sandbox.worktree, 'feature.txt'), 'work\n');
  const { status, output } = runScript(sandbox, 'finish', 'sample', sandbox.name);
  check(
    status !== 0 && output.includes('uncommitted'),
    'finish refuses while the worktree has uncommitted changes',
    output,
  );
  git(sandbox.worktree, 'add', '-A');
  git(sandbox.worktree, 'commit', '-q', '-m', 'feature');
};

const checkFinishRefusesArtifactCollision = (sandbox: Sandbox): void => {
  const reviewName = `${sandbox.name}-review.md`;
  const existingReview = path.join(sandbox.repoArtifacts, reviewName);
  fs.writeFileSync(path.join(sandbox.worktreeArtifacts, reviewName), 'review\n');
  fs.writeFileSync(existingReview, 'older review\n');
  const { status, output } = runScript(sandbox, 'finish', 'sample', sandbox.name);
  check(status !== 0 && output.includes('already exists'), 'finish refuses to overwrite an existing artifact', output);
  fs.rmSync(existingReview);
};

const checkFinishMergesBranch = (sandbox: Sandbox): void => {
  check(fs.existsSync(path.join(sandbox.repo, 'feature.txt')), 'finish merges the branch into the main checkout');
  check(!fs.existsSync(sandbox.worktree), 'finish removes the worktree folder');
  check(!git(sandbox.repo, 'branch', '--list', sandbox.name), 'finish deletes the merged branch');
  check(git(sandbox.repo, 'worktree', 'list').split('\n').length === 1, 'finish leaves only the main checkout');
};

const checkFinish = (sandbox: Sandbox): void => {
  const { status, output } = runScript(sandbox, 'finish', 'sample', sandbox.name);
  check(status === 0, 'finish exits 0 once the worktree is committed', output);
  check(
    fs.existsSync(path.join(sandbox.repoArtifacts, `${sandbox.name}-review.md`)),
    'finish moves the review artifact into the repo artifact folder',
  );
  check(!fs.existsSync(sandbox.worktreeArtifacts), 'finish removes the worktree artifact folder');
  checkFinishMergesBranch(sandbox);
};

const checkFinishMergesTrackerFolder = (sandbox: Sandbox): void => {
  fs.mkdirSync(path.join(sandbox.worktreeArtifacts, 'jira'), { recursive: true });
  fs.mkdirSync(path.join(sandbox.repoArtifacts, 'jira'), { recursive: true });
  fs.writeFileSync(path.join(sandbox.worktreeArtifacts, 'jira', `${TICKET_KEY}-ticket.json`), '{}\n');
  fs.writeFileSync(path.join(sandbox.repoArtifacts, 'jira', 'PROJ-0-ticket.json'), '{}\n');
  fs.writeFileSync(path.join(sandbox.worktreeArtifacts, `${TICKET_KEY}-review.md`), 'review\n');
  checkFinish(sandbox);
  check(
    fs.existsSync(path.join(sandbox.repoArtifacts, 'jira', `${TICKET_KEY}-ticket.json`))
    && fs.existsSync(path.join(sandbox.repoArtifacts, 'jira', 'PROJ-0-ticket.json')),
    'finish merges a tracker subfolder into the existing one without dropping its files',
  );
};

const runCustomPlanScenario = (): void => {
  console.log('\ncustom plan stem\n');
  const sandbox = createSandbox(PLAN_STEM);
  try {
    fs.writeFileSync(path.join(sandbox.repoArtifacts, `${PLAN_STEM}.md`), '# plan\n');
    checkStartRejectsUnknownAction(sandbox);
    checkStart(sandbox, `-c ${sandbox.repoArtifacts}/${PLAN_STEM}.md -a fix`, '-a', 'fix', '-b', 'master');
    checkFinishRefusesDirtyWorktree(sandbox);
    checkFinishRefusesArtifactCollision(sandbox);
    checkFinish(sandbox);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const runTicketScenario = (): void => {
  console.log('\nticket key\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    checkStart(sandbox, `-k ${TICKET_KEY} -a <action>`);
    checkFinishRefusesDirtyWorktree(sandbox);
    checkFinishMergesTrackerFolder(sandbox);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const removeWorktreeByHand = (sandbox: Sandbox): void => {
  fs.writeFileSync(path.join(sandbox.worktree, 'feature.txt'), 'work\n');
  git(sandbox.worktree, 'add', '-A');
  git(sandbox.worktree, 'commit', '-q', '-m', 'feature');
  git(sandbox.repo, 'merge', '-q', sandbox.name);
  git(sandbox.repo, 'worktree', 'remove', sandbox.worktree);
  git(sandbox.repo, 'branch', '-d', sandbox.name);
  fs.writeFileSync(path.join(sandbox.worktreeArtifacts, `${sandbox.name}-review.md`), 'review\n');
};

const checkFinishAfterWorktreeRemoved = (sandbox: Sandbox): void => {
  const { status, output } = runScript(sandbox, 'finish', 'sample', sandbox.name);
  check(status === 0, 'finish exits 0 when the worktree was already removed', output);
  check(output.includes('already removed'), 'finish says the worktree was already removed', output);
  check(
    fs.existsSync(path.join(sandbox.repoArtifacts, `${sandbox.name}-review.md`)),
    'finish still moves the artifacts when the worktree is gone',
  );
  check(!fs.existsSync(sandbox.worktreeArtifacts), 'finish removes the worktree artifact folder when the worktree is gone');
};

const runRemovedWorktreeScenario = (): void => {
  console.log('\nworktree removed by hand before finish\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    runScript(sandbox, 'start', 'sample', sandbox.name);
    removeWorktreeByHand(sandbox);
    checkFinishAfterWorktreeRemoved(sandbox);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const main = async (): Promise<void> => {
  console.log('\nwf-worktree skill script: start and finish');
  runCustomPlanScenario();
  runTicketScenario();
  runRemovedWorktreeScenario();
  summarise(counts);
};

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
