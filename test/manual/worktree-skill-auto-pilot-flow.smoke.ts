/**
 * Manual smoke test: the worktree SKILL.md and worktree.sh agree on the auto-pilot command
 *
 * Run: nr test:manual worktree-skill-auto-pilot-flow.smoke
 *
 * Verifies:
 *   1. SKILL.md contains `wf issue --auto-pilot --no-branch --to commit`
 *   2. SKILL.md has no `--to review` and no `wf issue:commit` command line
 *   3. The SKILL.md description mentions `--auto-pilot --no-branch --to commit`
 *   4. worktree.sh prints every flag the SKILL.md command uses
 *   5. `issue --help` from the compiled CLI lists --auto-pilot, --no-branch and --to
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const skillDir = path.join(projectRoot, 'src', 'skills', 'content', 'worktree');
const AUTO_PILOT_COMMAND = 'wf issue --auto-pilot --no-branch --to commit';
const requiredFlags = ['--auto-pilot', '--no-branch', '--to commit'];
const helpFlags = ['--auto-pilot', '--no-branch', '--to'];

const check = (ok: boolean, message: string, detail?: string): void => {
  if (ok) pass(message);
  else fail(message, detail);
};

const getHelpOutput = (): string => {
  const distMain = path.join(projectRoot, 'dist', 'main.js');
  try {
    return execSync(`node ${distMain} issue --help`, { encoding: 'utf-8', cwd: os.tmpdir() });
  } catch (err: any) {
    return (err.stdout ?? '') + (err.stderr ?? '');
  }
};

const checkSkill = (skill: string): void => {
  const description = skill.split('\n').find(line => line.startsWith('description:')) ?? '';
  check(skill.includes(AUTO_PILOT_COMMAND), `SKILL.md contains \`${AUTO_PILOT_COMMAND}\``);
  check(
    !skill.includes('--to review') && !/^wf issue:commit|&& wf issue:commit/m.test(skill),
    'SKILL.md has no --to review and no wf issue:commit command line',
  );
  check(
    description.includes('--auto-pilot --no-branch --to commit'),
    'SKILL.md description mentions --auto-pilot --no-branch --to commit',
    description,
  );
};

const checkScript = (script: string): void => {
  for (const flag of requiredFlags) check(script.includes(flag), `worktree.sh prints ${flag}`);
};

const checkHelp = (help: string): void => {
  for (const flag of helpFlags) check(help.includes(flag), `issue --help lists ${flag}`, help.slice(0, 300));
};

const main = (): void => {
  console.log('\n worktree skill auto-pilot flow\n');
  checkSkill(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8'));
  checkScript(fs.readFileSync(path.join(skillDir, 'worktree.sh'), 'utf-8'));
  checkHelp(getHelpOutput());
  summarise(counts);
};

main();
