/**
 * Manual smoke test: the worktree skill script creates and finishes a worktree for a plan or ticket
 *
 * Run: nr test:manual worktree-script.smoke
 *
 * Verifies:
 *   1. `implement` creates `<repo>-<name>` beside the repo on a new branch named `<name>`
 *   2. `implement` copies wf.config.* and verification.policy.json into the worktree
 *   3. `implement` creates the worktree's wf artifact folder under WF_HOME
 *   4. `implement` resolves a bare repo name through WF_REPOS_DIR
 *   5. `implement` prints a `wf issue --auto-pilot --no-branch --to commit` command with a `-c` hint when
 *      `~/.wf/<repo>/<name>.md` exists, else a `-k` hint, with `-a` filled in
 *      from `implement -a <action>` and rejected when it is not feature, fix or investigate
 *   6. `finish` refuses while the worktree has uncommitted changes
 *   7. `finish` moves flat and tracker-nested artifacts into the repo's artifact folder
 *   8. `finish` merges the branch, removes the worktree and deletes the branch
 *   9. `finish` refuses to overwrite an artifact that already exists in the repo's folder
 *  10. `finish` folds `<repo>-<name>-review` artifacts into the repo's folder, deletes the criteria copies and
 *      removes a leftover `-review` worktree, with or without the implement worktree
 *  11. `finish` refuses before merging when the same review artifact sits in both folders
 *  12. `finish` lists every colliding artifact with its source and existing target and says nothing was moved
 *  13. `finish` fetches origin and refuses when the base branch is behind its origin copy
 *  14. `finish` notes files that the base branch and the worktree branch both changed since the fork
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
const scriptPath = path.join(projectRoot, 'src', 'skills', 'content', 'worktree', 'worktree.sh');
const PLAN_STEM = '2026-11-26-sample-plan';
const TICKET_KEY = 'PROJ-1';
const autoPilotPrefix = 'wf issue --auto-pilot --no-branch --to commit';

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

const runScriptIn = (cwd: string, sandbox: Sandbox, ...args: string[]): ScriptResult => {
  const result = spawnSync('sh', [scriptPath, ...args], {
    cwd,
    env: { ...gitEnv, WF_HOME: sandbox.wfHome, WF_REPOS_DIR: sandbox.reposDir },
    encoding: 'utf-8',
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

const runScript = (sandbox: Sandbox, ...args: string[]): ScriptResult => runScriptIn(sandbox.root, sandbox, ...args);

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
  const sandbox = sandboxPaths(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-smoke-')), name);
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
  check(fs.existsSync(path.join(sandbox.worktree, 'wf.config.ts')), 'implement copies wf.config.ts into the worktree');
  check(
    fs.existsSync(path.join(sandbox.worktree, 'verification.policy.json')),
    'implement copies verification.policy.json into the worktree',
  );
  check(fs.existsSync(sandbox.worktreeArtifacts), 'implement creates the worktree artifact folder under WF_HOME');
};

const checkStartRejectsUnknownAction = (sandbox: Sandbox): void => {
  const { status, output } = runScript(sandbox, 'implement', '-a', 'bogus', sandbox.name, '-r', 'sample');
  check(status !== 0 && output.includes('action'), 'implement rejects an action outside feature|fix|investigate', output);
  check(!fs.existsSync(sandbox.worktree), 'implement creates nothing when the action is rejected');
};

const checkStart = (sandbox: Sandbox, expectedHint: string, ...startFlags: string[]): void => {
  const { status, output } = runScript(sandbox, 'implement', ...startFlags, sandbox.name, '-r', 'sample');
  check(status === 0, 'implement exits 0 when given a bare repo name resolved via WF_REPOS_DIR', output);
  check(fs.existsSync(path.join(sandbox.worktree, '.git')), 'implement creates the worktree beside the repo', output);
  check(
    fs.existsSync(sandbox.worktree) && git(sandbox.worktree, 'branch', '--show-current') === sandbox.name,
    'implement checks out a new branch named after the plan stem or ticket key',
  );
  checkStartProvisionsWorktree(sandbox);
  check(output.includes(expectedHint), `implement prints the next command with ${expectedHint}`, output);
  check(!output.includes('--to review'), 'implement no longer prints --to review', output);
};

const checkFinishRefusesDirtyWorktree = (sandbox: Sandbox): void => {
  fs.writeFileSync(path.join(sandbox.worktree, 'feature.txt'), 'work\n');
  const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
  check(
    status !== 0 && output.includes('uncommitted'),
    'finish refuses while the worktree has uncommitted changes',
    output,
  );
  git(sandbox.worktree, 'add', '-A');
  git(sandbox.worktree, 'commit', '-q', '-m', 'feature');
};

const plantCollidingArtifacts = (sandbox: Sandbox, collidingNames: readonly string[]): void => {
  for (const collidingName of collidingNames) {
    fs.writeFileSync(path.join(sandbox.worktreeArtifacts, collidingName), 'review\n');
    fs.writeFileSync(path.join(sandbox.repoArtifacts, collidingName), 'older review\n');
  }
};

const removeCollidingArtifacts = (sandbox: Sandbox, collidingNames: readonly string[]): void => {
  const [keptInWorktree, ...discarded] = collidingNames;
  fs.rmSync(path.join(sandbox.repoArtifacts, keptInWorktree));
  for (const name of discarded) {
    fs.rmSync(path.join(sandbox.repoArtifacts, name));
    fs.rmSync(path.join(sandbox.worktreeArtifacts, name));
  }
};

const listsEveryCollision = (sandbox: Sandbox, output: string, collidingNames: readonly string[]): boolean =>
  collidingNames.every(
    collidingName =>
      output.includes(path.join(sandbox.worktreeArtifacts, collidingName))
      && output.includes(path.join(sandbox.repoArtifacts, collidingName)),
  );

const checkFinishRefusesArtifactCollision = (sandbox: Sandbox): void => {
  const collidingNames = [`${sandbox.name}-review.md`, `${sandbox.name}-notes.md`];
  plantCollidingArtifacts(sandbox, collidingNames);
  const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
  check(status !== 0 && output.includes('already exists'), 'finish refuses to overwrite an existing artifact', output);
  check(output.includes('nothing was moved'), 'finish says nothing was moved when it refuses', output);
  check(
    listsEveryCollision(sandbox, output, collidingNames),
    'finish lists every colliding file with its source and existing target',
    output,
  );
  check(!output.includes('/./'), 'finish prints collision paths without a ./ segment', output);
  removeCollidingArtifacts(sandbox, collidingNames);
};

const checkFinishMergesBranch = (sandbox: Sandbox): void => {
  check(fs.existsSync(path.join(sandbox.repo, 'feature.txt')), 'finish merges the branch into the main checkout');
  check(!fs.existsSync(sandbox.worktree), 'finish removes the worktree folder');
  check(!git(sandbox.repo, 'branch', '--list', sandbox.name), 'finish deletes the merged branch');
  check(git(sandbox.repo, 'worktree', 'list').split('\n').length === 1, 'finish leaves only the main checkout');
};

const checkFinish = (sandbox: Sandbox): void => {
  const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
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
    checkStart(sandbox, `${autoPilotPrefix} -c ${sandbox.repoArtifacts}/${PLAN_STEM}.md -a fix`, '-a', 'fix', '-b', 'master');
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
    checkStart(sandbox, `${autoPilotPrefix} -k ${TICKET_KEY} -a <action>`);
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
  const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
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
    runScript(sandbox, 'implement', sandbox.name, '-r', 'sample');
    removeWorktreeByHand(sandbox);
    checkFinishAfterWorktreeRemoved(sandbox);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const REVIEW_ARTIFACT_FILE = 'x-review.md';

const reviewArtifactsOf = (sandbox: Sandbox): string => path.join(sandbox.wfHome, `sample-${sandbox.name}-review`);

const reviewWorktreeOf = (sandbox: Sandbox): string => path.join(sandbox.reposDir, `sample-${sandbox.name}-review`);

const plantReviewFolder = (sandbox: Sandbox, artifactFile: string): void => {
  const reviewArtifacts = reviewArtifactsOf(sandbox);
  fs.mkdirSync(reviewArtifacts, { recursive: true });
  fs.writeFileSync(path.join(reviewArtifacts, artifactFile), 'review\n');
  fs.writeFileSync(path.join(reviewArtifacts, 'bar-review-criteria.md'), 'copy\n');
  fs.writeFileSync(path.join(reviewArtifacts, 'review-criteria.md'), 'copy\n');
  fs.writeFileSync(path.join(sandbox.repoArtifacts, 'bar-review-criteria.md'), 'original\n');
};

const plantLeftoverReviewWorktree = (sandbox: Sandbox): void => {
  git(sandbox.repo, 'worktree', 'add', '--detach', reviewWorktreeOf(sandbox), 'HEAD');
};

const commitFeature = (sandbox: Sandbox): void => {
  fs.writeFileSync(path.join(sandbox.worktree, 'feature.txt'), 'work\n');
  git(sandbox.worktree, 'add', '-A');
  git(sandbox.worktree, 'commit', '-q', '-m', 'feature');
};

const checkReviewArtifactsFolded = (sandbox: Sandbox, artifactFile: string, label: string): void => {
  check(
    fs.existsSync(path.join(sandbox.repoArtifacts, artifactFile)),
    `finish folds the review artifact into the repo artifact folder (${label})`,
  );
  check(
    fs.readFileSync(path.join(sandbox.repoArtifacts, 'bar-review-criteria.md'), 'utf-8') === 'original\n',
    `finish keeps the original criteria file (${label})`,
  );
  check(
    !fs.existsSync(path.join(sandbox.repoArtifacts, 'review-criteria.md')),
    `finish does not copy criteria into the repo artifact folder (${label})`,
  );
  check(!fs.existsSync(reviewArtifactsOf(sandbox)), `finish removes the review artifact folder (${label})`);
};

const checkReviewFolded = (sandbox: Sandbox, artifactFile: string, output: string, label: string): void => {
  checkReviewArtifactsFolded(sandbox, artifactFile, label);
  check(output.split('deleted criteria copy:').length === 3, `finish reports both criteria copies deleted (${label})`, output);
  check(!fs.existsSync(reviewWorktreeOf(sandbox)), `finish removes the review worktree folder (${label})`);
  check(
    git(sandbox.repo, 'worktree', 'list').split('\n').length === 1,
    `finish leaves only the main checkout (${label})`,
  );
};

const plantReviewLeftovers = (sandbox: Sandbox): void => {
  plantReviewFolder(sandbox, `${sandbox.name}-review.md`);
  plantLeftoverReviewWorktree(sandbox);
};

const runFinishFromWorktreeScenario = (): void => {
  console.log('\nfinish run from inside the worktree\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    runScript(sandbox, 'implement', sandbox.name, '-r', 'sample');
    commitFeature(sandbox);
    const { status, output } = runScriptIn(sandbox.worktree, sandbox, 'finish', sandbox.name);
    check(status === 0, 'finish exits 0 from inside the worktree', output);
    check(!output.includes('already removed'), 'finish does not mistake the worktree for the repo', output);
    check(!fs.existsSync(sandbox.worktree), 'finish removes the worktree it was run from');
    check(git(sandbox.repo, 'branch', '--list', sandbox.name) === '', 'finish deletes the branch');
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const runUnknownNameScenario = (): void => {
  console.log('\nfinish with a name that matches nothing\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    const { status, output } = runScript(sandbox, 'finish', `sample-${sandbox.name}`, '-r', 'sample');
    check(status !== 0 && output.includes('nothing to finish'), 'finish fails when the name matches nothing', output);
    check(!output.includes('already removed'), 'finish does not claim the worktree was already removed', output);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const unsafeNameAttempts: Array<[string, string[]]> = [
  ['implement with a slash', ['implement', 'feat/x', '-r', 'sample']],
  ['finish with a slash', ['finish', 'feat/x', '-r', 'sample']],
  ['review -c with a slash', ['review', '-c', 'feat/x', '-r', 'sample']],
  ['review -k with a slash', ['review', '-k', 'feat/x', '-r', 'sample']],
  ['review -o with a parent path', ['review', '-o', '../x.md', '-r', 'sample']],
  ['review -o with a subfolder', ['review', '-o', 'a/x.md', '-r', 'sample']],
];

const checkUnsafeNamesRejected = (sandbox: Sandbox): void => {
  for (const [label, args] of unsafeNameAttempts) {
    const { status, output } = runScript(sandbox, ...args);
    check(status !== 0 && /must not contain|must be a plain file name/.test(output), `${label} is rejected`, output);
  }
  check(!fs.existsSync(path.join(sandbox.reposDir, 'sample-feat')), 'no stray parent folder is created');
};

const runUnsafeNameScenario = (): void => {
  console.log('\nnames that would break folder or branch paths\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    checkUnsafeNamesRejected(sandbox);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const runReviewFoldScenario = (): void => {
  console.log('\nfinish folds a review folder back\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    runScript(sandbox, 'implement', sandbox.name, '-r', 'sample');
    commitFeature(sandbox);
    plantReviewLeftovers(sandbox);
    const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
    check(status === 0, 'finish exits 0 when a review folder and worktree are left over', output);
    checkReviewFolded(sandbox, `${sandbox.name}-review.md`, output, 'implement worktree present');
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const runReviewFoldAfterRemovalScenario = (): void => {
  console.log('\nfinish folds a review folder when the implement worktree is already removed\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    runScript(sandbox, 'implement', sandbox.name, '-r', 'sample');
    removeWorktreeByHand(sandbox);
    fs.rmSync(sandbox.worktreeArtifacts, { recursive: true, force: true });
    plantReviewLeftovers(sandbox);
    const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
    check(status === 0 && output.includes('already removed'), 'finish takes the already-removed path', output);
    checkReviewFolded(sandbox, `${sandbox.name}-review.md`, output, 'implement worktree removed');
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const runReviewCollisionScenario = (): void => {
  console.log('\nfinish refuses a review artifact present in both folders\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    runScript(sandbox, 'implement', sandbox.name, '-r', 'sample');
    commitFeature(sandbox);
    plantReviewFolder(sandbox, REVIEW_ARTIFACT_FILE);
    fs.writeFileSync(path.join(sandbox.worktreeArtifacts, REVIEW_ARTIFACT_FILE), 'review\n');
    const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
    check(status !== 0 && output.includes('already exists'), 'finish refuses a duplicate review artifact', output);
    check(git(sandbox.repo, 'branch', '--list', sandbox.name) !== '', 'finish merges nothing on a collision');
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const checkRemovedWorktreeCollision = (sandbox: Sandbox, output: string): void => {
  check(output.includes('already exists'), 'finish refuses a collision when worktree is already removed', output);
  check(
    fs.existsSync(path.join(sandbox.worktreeArtifacts, REVIEW_ARTIFACT_FILE))
    && fs.readFileSync(path.join(sandbox.worktreeArtifacts, REVIEW_ARTIFACT_FILE), 'utf-8') === 'implement\n',
    'finish keeps the implement artifact when refusing',
  );
  check(fs.existsSync(path.join(reviewArtifactsOf(sandbox), REVIEW_ARTIFACT_FILE)), 'finish keeps the review-folder artifact when refusing');
  check(!fs.existsSync(path.join(sandbox.repoArtifacts, REVIEW_ARTIFACT_FILE)), 'finish does not create the repo artifact when refusing');
};

const runRemovedWorktreeCollisionScenario = (): void => {
  console.log('\nfinish refuses a review collision when the worktree is already removed\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    runScript(sandbox, 'implement', sandbox.name, '-r', 'sample');
    git(sandbox.repo, 'worktree', 'remove', '--force', sandbox.worktree);
    plantReviewFolder(sandbox, REVIEW_ARTIFACT_FILE);
    fs.writeFileSync(path.join(sandbox.worktreeArtifacts, REVIEW_ARTIFACT_FILE), 'implement\n');
    const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
    check(status !== 0, 'finish exits non-zero on a collision when worktree is already removed', output);
    checkRemovedWorktreeCollision(sandbox, output);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const attachOrigin = (sandbox: Sandbox): string => {
  const origin = path.join(sandbox.root, 'origin.git');
  git(sandbox.root, 'init', '-q', '--bare', '-b', 'master', origin);
  git(sandbox.repo, 'remote', 'add', 'origin', origin);
  git(sandbox.repo, 'push', '-q', 'origin', 'master');
  return origin;
};

const pushCommitFromAnotherClone = (sandbox: Sandbox, origin: string): void => {
  const clone = path.join(sandbox.root, 'other-clone');
  git(sandbox.root, 'clone', '-q', origin, clone);
  fs.writeFileSync(path.join(clone, 'upstream.txt'), 'upstream\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'upstream');
  git(clone, 'push', '-q', 'origin', 'master');
};

const checkFinishRefusesBehindOrigin = (sandbox: Sandbox): void => {
  const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
  check(status !== 0 && output.includes('behind origin/master'), 'finish refuses when master is behind origin', output);
  check(output.includes('merge --ff-only origin/master'), 'finish tells how to update the base branch', output);
  check(git(sandbox.repo, 'branch', '--list', sandbox.name) !== '', 'finish merges nothing when the base is behind');
};

const runBehindOriginScenario = (): void => {
  console.log('\nfinish refuses when the base branch is behind origin\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    const origin = attachOrigin(sandbox);
    runScript(sandbox, 'implement', sandbox.name, '-r', 'sample');
    commitFeature(sandbox);
    pushCommitFromAnotherClone(sandbox, origin);
    checkFinishRefusesBehindOrigin(sandbox);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const commitOnMaster = (sandbox: Sandbox, file: string, content: string): void => {
  fs.writeFileSync(path.join(sandbox.repo, file), content);
  git(sandbox.repo, 'add', '-A');
  git(sandbox.repo, 'commit', '-q', '-m', `change ${file}`);
};

const sharedFileContent = (first: string, last: string): string =>
  `${first}\n${Array.from({ length: 8 }, (_, index) => `line ${index}`).join('\n')}\n${last}\n`;

const planOverlappingEdits = (sandbox: Sandbox): void => {
  commitOnMaster(sandbox, 'shared.txt', sharedFileContent('first', 'last'));
  runScript(sandbox, 'implement', sandbox.name, '-r', 'sample');
  fs.writeFileSync(path.join(sandbox.worktree, 'shared.txt'), sharedFileContent('first changed on branch', 'last'));
  git(sandbox.worktree, 'add', '-A');
  git(sandbox.worktree, 'commit', '-q', '-m', 'branch change');
  commitOnMaster(sandbox, 'shared.txt', sharedFileContent('first', 'last changed on master'));
};

const runBaseOverlapScenario = (): void => {
  console.log('\nfinish notes files that the base branch and the worktree both changed\n');
  const sandbox = createSandbox(TICKET_KEY);
  try {
    planOverlappingEdits(sandbox);
    const { status, output } = runScript(sandbox, 'finish', sandbox.name, '-r', 'sample');
    check(status === 0, 'finish still succeeds when the overlapping edits do not conflict', output);
    check(output.includes('may conflict') && output.includes('shared.txt'), 'finish names the overlapping file', output);
  } finally {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
};

const scenarios: ReadonlyArray<() => void> = [
  runCustomPlanScenario,
  runTicketScenario,
  runRemovedWorktreeScenario,
  runFinishFromWorktreeScenario,
  runUnknownNameScenario,
  runUnsafeNameScenario,
  runReviewFoldScenario,
  runReviewFoldAfterRemovalScenario,
  runReviewCollisionScenario,
  runRemovedWorktreeCollisionScenario,
  runBehindOriginScenario,
  runBaseOverlapScenario,
];

const main = async (): Promise<void> => {
  console.log('\nworktree skill script: implement and finish');
  for (const scenario of scenarios) scenario();
  summarise(counts);
};

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
