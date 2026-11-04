/**
 * Manual smoke test: the hook commands deployed by sync:hooks deny a .vue edit until
 * frontend-design-nuxt is marked and a .tsx edit until frontend-design-react is marked
 *
 * Run: nr test:manual skill-gate-deployed-frontend-flow.smoke
 *
 * Verifies:
 *   1. sync:hooks exits 0 against a seeded fake HOME
 *   2. with coding-style and test-driven-development marked, the deployed PreToolUse command denies a .vue
 *      edit naming only frontend-design-nuxt
 *   3. the deployed PreToolUse command passes a .ts edit silently
 *   4. after the deployed PostToolUse command marks frontend-design-nuxt, the .vue edit passes silently
 *   5. three marker files exist under the fake HOME
 */
import * as path from 'node:path';
import chalk from 'chalk';
import { claudeCommandFor, runDeployedCommand, runSyncHooks, seedHome } from './support/deployed-hooks-harness';
import { createReporter, summarise } from './support/reporter';
import { editCheckInput, isSilentPass, skillMarkInput } from './support/skill-gate-harness';
import { createFakeHome as createMockHome, listEntries, removeFakeHome } from './support/skills-sync-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const SESSION_ID = 'smoke-deployed-session';
const FRONTEND_SKILL = 'frontend-design-nuxt';
const REACT_SKILL = 'frontend-design-react';
const UNIVERSAL_SKILLS = ['coding-style', 'test-driven-development'];
const TYPESCRIPT_SKILL = 'typescript';

const denyReasonOf = (stdout: string): string => {
  try {
    const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
    return parsed.hookSpecificOutput?.permissionDecisionReason ?? '';
  } catch {
    return '';
  }
};

const edit = (home: string, filePath: string) =>
  runDeployedCommand(claudeCommandFor(home, 'PreToolUse', 'Edit|Write|MultiEdit|NotebookEdit'), {
    home,
    input: editCheckInput(SESSION_ID, filePath),
  });

const mark = (home: string, skill: string): void => {
  runDeployedCommand(claudeCommandFor(home, 'PostToolUse', 'Skill'), {
    home,
    input: skillMarkInput(SESSION_ID, skill),
  });
};

const checkDeniedUntilMarked = (home: string): void => {
  console.log(chalk.bold('\nTest 2: deployed check denies .vue until frontend-design-nuxt is marked'));
  for (const skill of UNIVERSAL_SKILLS) mark(home, skill);
  const reason = denyReasonOf(edit(home, '/x/src/a.vue').stdout);
  assert('.vue deny names frontend-design-nuxt', reason.includes(FRONTEND_SKILL), reason);
  assert('.vue deny omits universal skills', UNIVERSAL_SKILLS.every(skill => !reason.includes(skill)), reason);
  mark(home, TYPESCRIPT_SKILL);
  const ts = edit(home, '/x/src/a.ts');
  assert('.ts edit passes silently once typescript is marked', isSilentPass(ts), ts.stdout + ts.stderr);
};

const checkUnlockedAfterMark = (home: string): void => {
  console.log(chalk.bold('\nTest 3: deployed mark unlocks .vue'));
  mark(home, FRONTEND_SKILL);
  const vue = edit(home, '/x/src/a.vue');
  assert('.vue edit passes silently', isSilentPass(vue), vue.stdout + vue.stderr);
  const markers = listEntries(path.join(home, '.claude', 'skill-gate-markers'));
  assert('four markers exist', markers.length === 4, markers.join(', '));
};

const checkReactDeniedUntilMarked = (home: string): void => {
  console.log(chalk.bold('\nTest 4: deployed check denies .tsx until frontend-design-react is marked'));
  const reason = denyReasonOf(edit(home, '/x/src/a.tsx').stdout);
  assert('.tsx deny names frontend-design-react', reason.includes(REACT_SKILL), reason);
  assert('.tsx deny omits frontend-design-nuxt', !reason.includes(FRONTEND_SKILL), reason);
  assert('.tsx deny omits universal skills', UNIVERSAL_SKILLS.every(skill => !reason.includes(skill)), reason);
  mark(home, REACT_SKILL);
  const tsx = edit(home, '/x/src/a.tsx');
  assert('.tsx edit passes silently once marked', isSilentPass(tsx), tsx.stdout + tsx.stderr);
};

const runChecks = (home: string): void => {
  seedHome(home);
  console.log(chalk.bold('Test 1: sync run'));
  const sync = runSyncHooks(home);
  assert('sync:hooks exits 0', sync.status === 0, sync.stderr);
  checkDeniedUntilMarked(home);
  checkUnlockedAfterMark(home);
  checkReactDeniedUntilMarked(home);
};

const main = (): void => {
  console.log(chalk.bold.cyan('\n  skill-gate deployed frontend flow smoke test\n'));
  const home = createMockHome();
  try {
    runChecks(home);
  } finally {
    removeFakeHome(home);
  }
  summarise(counts);
};

main();
